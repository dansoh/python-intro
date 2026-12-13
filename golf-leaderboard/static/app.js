/* Live golf leaderboard: client app.
 * One state object comes from the server (initially and on every change via
 * Server-Sent Events). Everything on screen is derived from it. */
(() => {
  "use strict";

  // The course is 9, 18, 27 or 36 holes: however many pars the host has set. Holes are grouped in nines.
  const MAX_PER_PHONE = 4; // a scorekeeper can keep score for their group, up to a foursome
  const NINE_LABELS = ["Out", "In", "3rd", "4th"];
  const holeCount = () => S.state.tournament.pars.length;
  const nineCount = () => holeCount() / 9;
  // Multi-day events: the pars list holds every round back to back (2 rounds of 18 = 36 holes).
  const roundCount = () => S.state?.tournament.rounds || 1;
  const roundLen = () => holeCount() / roundCount();
  const roundOf = (i) => Math.floor(i / roundLen());
  const holeNo = (i) => (i % roundLen()) + 1; // hole number within its round
  const holeLabel = (i) => (roundCount() > 1 ? `R${roundOf(i) + 1} · ${holeNo(i)}` : `${i + 1}`);

  // ---------- storage (never trusted to exist) ----------
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
    session: {
      get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
      set(key, v) { try { v == null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, v); } catch {} },
    },
  };

  const S = {
    state: null,
    connected: false,
    view: null,
    mode: store.get("lb.mode", "gross"),
    sort: store.get("lb.sort", { key: "topar", dir: 1 }), // each viewer's own leaderboard sort
    recapRound: null,
    skinsRound: null, // round shown on Skins (null = the one in play)
    recapFocus: null, // a team spotlighted on the recap chart (tap its pill again to clear) // which round the Recap page shows (null = the latest one finished)
    viewRound: null, // multi-day: which round the board shows hole by hole (null = the latest being played)
    expanded: new Set(),
    ranks: new Map(),      // playerId -> last numeric rank, for movement arrows
    moves: new Map(),      // playerId -> +n / -n positions moved on last change
    seen: new Map(),       // playerId -> updatedAt, to flash rows that just changed
    flash: new Set(),
    devicePlayers: store.get("lb.players", []), // [{id, token}]
    active: store.get("lb.active", null),
    pin: store.session.get("lb.pin"),
    play: { hole: null, draft: null, draftPutts: undefined, forPlayer: null },
    adminDirty: new Map(), // "playerId:hole" -> value
    adminNine: 0,          // which nine the score grid shows on phones
    tvPage: 0,
  };

  // ---------- helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);

  function fmtToPar(n, started = true) {
    if (!started) return "–";
    if (n === 0) return "E";
    return n > 0 ? `+${n}` : String(n);
  }
  const fmtAvg = (x) => `${x > 0 ? "+" : ""}${x.toFixed(2)}`;
  const toParClass = (n, started = true) => (!started ? "tp-none" : n < 0 ? "tp-under" : n > 0 ? "tp-over" : "tp-even");

  function timeAgo(ts) {
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 45) return "just now";
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }

  function resultName(score, par) {
    if (score === 1) return "Hole in one";
    const d = score - par;
    return ({ "-3": "Albatross", "-2": "Eagle", "-1": "Birdie", 0: "Par", 1: "Bogey", 2: "Double bogey", 3: "Triple bogey" })[d]
      ?? (d < 0 ? `${-d} under` : `+${d}`);
  }

  function shortName(score, par) {
    if (score === 1) return "Ace";
    return ({ "-3": "Albatross", "-2": "Eagle", "-1": "Birdie", 0: "Par", 1: "Bogey", 2: "Dbl", 3: "Triple" })[score - par] ?? "";
  }

  function scoreClass(score, par) {
    if (score == null) return "";
    if (score === 1) return "sc-ace";
    const d = score - par;
    if (d <= -2) return "sc-eagle";
    if (d === -1) return "sc-birdie";
    if (d === 0) return "sc-par";
    if (d === 1) return "sc-bogey";
    return "sc-double";
  }

  // Handicap strokes received on a hole, allocated by stroke index.
  // A handicap is an 18-hole number, so it's scaled to the course length (27 holes = 1.5x the strokes).
  function strokesOn(handicap, si, holes) {
    if (handicap == null) return 0;
    const h = Math.round(handicap * holes / 18);
    if (h >= 0) return Math.floor(h / holes) + (si <= h % holes ? 1 : 0);
    return si > holes + h ? -1 : 0; // plus handicaps give strokes back on the easiest holes
  }

  // Stroke index per hole, numbered within its round (each round is its own course: 1-18, 1-18).
  // Older saves numbered every round together (1-36); ranking within each round reads those too.
  const siCache = new WeakMap();
  const perRound = (t) => t.pars.length / (t.rounds || 1);
  function holeIndex(t) {
    let out = siCache.get(t.strokeIndex);
    if (out) return out;
    const per = perRound(t);
    out = [];
    for (let r = 0; r * per < t.strokeIndex.length; r++) {
      const chunk = t.strokeIndex.slice(r * per, (r + 1) * per);
      const rank = [];
      chunk.map((v, j) => [v, j]).sort((x, y) => x[0] - y[0] || x[1] - y[1]).forEach(([, j], k) => { rank[j] = k + 1; });
      out.push(...rank);
    }
    siCache.set(t.strokeIndex, out);
    return out;
  }
  // Handicap strokes on hole i: an 18-hole handicap is spread over each round on that round's index.
  const strokesAt = (handicap, t, i) => strokesOn(handicap, holeIndex(t)[i], perRound(t));

  // Handicaps only count when the host turns on handicap scoring; otherwise they're ignored everywhere.
  const handicapsOn = () => !!S.state?.tournament.handicaps;
  const puttsOn = () => !!S.state?.tournament.putts; // host switch; off keeps score entry to one tap
  const hcp = (p) => (handicapsOn() ? p.handicap : null);
  const hasHandicaps = () => handicapsOn() && S.state.players.some((p) => p.handicap != null);
  const effectiveMode = () => (S.mode === "net" && hasHandicaps() ? "net" : "gross");

  // ---------- teams ----------
  // Format: "individual" ranks players; "scramble" and "bestball" rank teams.
  const fmt = () => S.state?.tournament.format || "individual";
  const teamFormat = () => fmt() !== "individual";
  const teamOf = (p) => (p?.teamId && S.state.teams.find((t) => t.id === p.teamId)) || null;
  const FORMAT_LABELS = { individual: "Individual", bestball: "Best ball", scramble: "Scramble" };

  // A team as a scorecard the board, skins and TV can treat like a player. Scramble: the team's own
  // card. Best ball: the low score on each hole, counted once every teammate who's playing has posted
  // it (or when the board is final).
  function teamUnits(state) {
    const t = state.tournament;
    const n = t.pars.length;
    return state.teams.map((team) => {
      const members = state.players.filter((p) => p.teamId === team.id);
      if (t.format === "scramble") {
        return { id: team.id, name: team.name, scores: team.scores, putts: team.putts, handicap: null, updatedAt: team.updatedAt, isTeam: true, members };
      }
      const playing = members.filter((p) => p.scores.some((x) => x != null));
      const scores = Array.from({ length: n }, (_, i) => {
        const posted = playing.map((p) => p.scores[i]).filter((x) => x != null);
        if (!posted.length || (posted.length < playing.length && !t.locked)) return null;
        return Math.min(...posted);
      });
      const updatedAt = Math.max(team.updatedAt, ...members.map((p) => p.updatedAt));
      return { id: team.id, name: team.name, scores, putts: scores.map(() => null), handicap: null, updatedAt, isTeam: true, members };
    });
  }
  const boardUnits = (state) => ((state.tournament.format || "individual") === "individual" ? state.players : teamUnits(state));

  // Individual format with teams: each team's players added together.
  function teamTotals(state, mode) {
    const rows = computeBoard(state, mode, state.players);
    return state.teams.map((team) => {
      const mine = rows.filter((r) => r.p.teamId === team.id);
      const started = mine.filter((r) => r.thru);
      return {
        team, members: mine.map((r) => r.p), started: started.length,
        toPar: sum(started.map((r) => r.toPar)), strokes: sum(started.map((r) => r.total)), holes: sum(mine.map((r) => r.thru)),
      };
    }).sort((a, b) => (!a.started !== !b.started ? (a.started ? -1 : 1) : a.toPar - b.toPar || a.team.name.localeCompare(b.team.name)));
  }

  // ---------- scoring ----------
  function playerStats(p, t) {
    const { pars } = t;
    let thru = 0, gross = 0, net = 0, toParG = 0, toParN = 0, putts = 0, puttHoles = 0;
    let birdies = 0, last = -1;
    const nines = Array.from({ length: pars.length / 9 }, () => null); // strokes per nine, null until one is played
    const nr = t.rounds || 1, len = pars.length / nr;
    const rounds = Array.from({ length: nr }, () => ({ played: 0, gross: 0, toPar: 0, toParN: 0 }));
    p.scores.forEach((s, i) => {
      if (s == null) return;
      thru++;
      gross += s;
      const strokes = strokesAt(hcp(p), t, i);
      net += s - strokes;
      toParG += s - pars[i];
      toParN += s - strokes - pars[i];
      const k = Math.floor(i / 9);
      nines[k] = (nines[k] ?? 0) + s;
      const rd = rounds[Math.floor(i / len)];
      rd.played++; rd.gross += s; rd.toPar += s - pars[i]; rd.toParN += s - strokes - pars[i];
      last = i;
      if (s - pars[i] <= -1) birdies++;
      if (puttsOn() && p.putts[i] != null) { putts += p.putts[i]; puttHoles++; }
    });
    // "Today" is the round of the latest hole played; a round counts as done once all its holes are in.
    const cur = last < 0 ? 0 : Math.floor(last / len);
    rounds.forEach((rd) => { rd.done = rd.played === len; });
    return { thru, gross, net, toParG, toParN, nines, putts: puttHoles ? putts : null, birdies, rounds, cur, roundLen: len };
  }

  function computeBoard(state, mode, units = boardUnits(state)) {
    const t = state.tournament;
    const rows = units.map((p) => {
      const st = playerStats(p, t);
      return { p, ...st, toPar: mode === "net" ? st.toParN : st.toParG, total: mode === "net" ? st.net : st.gross };
    });
    rows.sort((a, b) => {
      if (!a.thru !== !b.thru) return a.thru ? -1 : 1;
      if (!a.thru) return a.p.name.localeCompare(b.p.name);
      return a.toPar - b.toPar || b.thru - a.thru || a.p.name.localeCompare(b.p.name);
    });
    // Positions with ties ("T2").
    rows.forEach((r, i) => {
      if (!r.thru) { r.rank = null; r.pos = "–"; return; }
      const first = rows.findIndex((o) => o.thru && o.toPar === r.toPar);
      r.rank = first + 1;
      const tied = rows.filter((o) => o.thru && o.toPar === r.toPar).length > 1;
      r.pos = (tied ? "T" : "") + r.rank;
    });
    return rows;
  }

  function thruLabel(r) {
    if (!r.thru) return "–";
    if ((r.rounds?.length || 1) > 1) { // multi-day: holes played in today's round
      const rd = r.rounds[r.cur];
      return rd.done ? "F" : String(rd.played);
    }
    if (r.thru === r.p.scores.length) return "F";
    return String(r.thru);
  }
  const todayToPar = (r, mode) => { const rd = r.rounds[r.cur]; return mode === "net" ? rd.toParN : rd.toPar; };

  // ---------- network ----------
  async function api(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function adminApi(action, extra = {}) {
    return api("/api/admin", { pin: S.pin, action, ...extra });
  }

  function connect() {
    let es;
    let pollTimer = null;
    const startPolling = () => {
      if (pollTimer) return;
      pollTimer = setInterval(async () => {
        try {
          const res = await fetch("/api/state", { cache: "no-store" });
          if (res.ok) applyState(await res.json());
        } catch {}
      }, 10000);
    };
    const stopPolling = () => { clearInterval(pollTimer); pollTimer = null; };

    const open = () => {
      es = new EventSource("/api/stream");
      es.onopen = () => { S.connected = true; stopPolling(); renderLive(); };
      es.onmessage = (e) => {
        S.connected = true;
        try { applyState(JSON.parse(e.data)); } catch {}
      };
      es.onerror = () => {
        S.connected = false;
        renderLive();
        startPolling();
        if (es.readyState === EventSource.CLOSED) setTimeout(open, 4000);
      };
    };
    open();
    // Phones suspend background tabs: refresh immediately on return.
    document.addEventListener("visibilitychange", async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/api/state", { cache: "no-store" });
        if (res.ok) applyState(await res.json());
      } catch {}
    });
  }

  function applyState(next) {
    if (S.state && next.version < S.state.version) return;
    const first = !S.state;
    S.state = next;

    // Movement arrows and flash highlights, always tracked on gross + net separately would be noisy;
    // track them on the currently displayed mode.
    const board = computeBoard(next, effectiveMode());
    if ((next.tournament.format || "individual") !== "individual") board.push(...computeBoard(next, effectiveMode(), next.players));
    S.flash.clear();
    for (const r of board) {
      const prevRank = S.ranks.get(r.p.id);
      if (!first && prevRank != null && r.rank != null && prevRank !== r.rank) S.moves.set(r.p.id, prevRank - r.rank);
      if (r.rank != null) S.ranks.set(r.p.id, r.rank);
      const prevSeen = S.seen.get(r.p.id);
      if (!first && prevSeen != null && prevSeen !== r.p.updatedAt) S.flash.add(r.p.id);
      S.seen.set(r.p.id, r.p.updatedAt);
    }

    // Drop device players the host has removed.
    const ids = new Set(next.players.map((p) => p.id));
    const kept = S.devicePlayers.filter((d) => ids.has(d.id));
    if (kept.length !== S.devicePlayers.length) {
      S.devicePlayers = kept;
      store.set("lb.players", kept);
      if (!kept.some((d) => d.id === S.active)) setActive(kept[0]?.id ?? null);
    }

    renderChrome();
    renderView(false);
  }

  // ---------- routing ----------
  function route() {
    const parts = location.hash.replace(/^#\/?/, "").split("/");
    let view = parts[0] || "board";
    if (view === "claim" && parts[1] && parts[2]) {
      claimPlayer(parts[1], decodeURIComponent(parts[2]));
      history.replaceState(null, "", "#/play");
      view = "play";
    }
    if (!["board", "skins", "recap", "play", "join", "admin", "tv"].includes(view)) view = "board";
    if (view === "skins" && S.state && !S.state.tournament.skins) view = "board";
    if (view === "play" && !S.devicePlayers.length) view = "join";
    if (view === "join" && S.devicePlayers.length >= MAX_PER_PHONE) view = "play";
    const changed = view !== S.view;
    S.view = view;
    document.body.classList.toggle("is-tv", view === "tv");
    document.querySelectorAll(".view").forEach((el) => { el.hidden = el.id !== `view-${view}`; });
    document.querySelectorAll(".masthead [data-view]").forEach((a) => {
      const on = a.dataset.view === view || (view === "join" && a.dataset.view === "play" && !S.devicePlayers.length);
      a.classList.toggle("active", on);
      if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    });
    if (changed) window.scrollTo(0, 0);
    if (S.state) renderChrome();
    renderView(true);
  }

  function claimPlayer(id, token) {
    if (!S.devicePlayers.some((d) => d.id === id)) {
      S.devicePlayers.push({ id, token });
      store.set("lb.players", S.devicePlayers);
    }
    setActive(id);
  }

  function setActive(id) {
    S.active = id;
    store.set("lb.active", id);
    S.play = { hole: null, draft: null, draftPutts: undefined, forPlayer: null };
  }

  // ---------- chrome ----------
  function renderChrome() {
    const t = S.state.tournament;
    $("#tournament-name").textContent = t.name;
    $("#tournament-subtitle").textContent = t.subtitle || "Live Tournament Scoring";
    document.title = `${t.name} · Leaderboard`;
    const joinBtn = $('.hdr-join');
    $('.hdr-join-label').textContent = S.devicePlayers.length ? "Add player" : "Join";
    joinBtn.setAttribute("aria-label", S.devicePlayers.length ? "Add a player" : "Join");
    // The header button adds players; with nobody on this phone the My Round tab already says Join.
    joinBtn.hidden = !S.devicePlayers.length || S.devicePlayers.length >= MAX_PER_PHONE;
    // With nobody on this phone yet, My Round opens the join form, so say so.
    $('.tab-play').textContent = S.devicePlayers.length ? "My Round" : "Join";
    $('.tabs a[data-view="skins"]').hidden = !t.skins;
    $('.tabs a[data-view="recap"]').hidden = !recapRounds(S.state).length;
    if (S.view === "skins" && !t.skins) location.hash = "#/board";
    renderLive();
  }

  function renderLive() {
    const el = $("#live");
    const label = $("#live-label");
    if (!S.state) { el.dataset.state = "connecting"; label.textContent = "Connecting"; return; }
    el.dataset.state = S.connected ? "live" : "offline";
    label.textContent = S.connected ? "Live" : "Reconnecting";
    el.title = `Last update ${timeAgo(S.state.updatedAt)}`;
  }

  function toast(msg, kind = "") {
    const el = $("#toast");
    el.textContent = msg;
    el.className = `toast show ${kind}`;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { el.className = "toast"; }, 2600);
  }

  // ---------- views ----------
  function renderView(entering) {
    // A race replay in progress holds live redraws of its page until it finishes (or is stopped).
    if (!entering && S.state && ((S.view === "recap" && S.rcReplays?.some((r) => r.active)) || (S.view === "tv" && S.tvReplay?.running))) { S.replayPending = true; return; }
    if (entering && S.view === "tv") S.tvLastPanel = null; // the first TV draw opens with a replay
    if (!S.state) {
      const el = $(`#view-${S.view}`);
      if (el && !el.innerHTML) el.innerHTML = `<div class="loading"><span class="spinner"></span> Loading the leaderboard…</div>`;
      return;
    }
    ({ board: renderBoard, skins: renderSkins, recap: renderRecap, play: renderPlay, join: renderJoin, admin: renderAdmin, tv: renderTv })[S.view](entering);
  }

  // ----- Leaderboard -----
  function renderBoard() {
    const el = $("#view-board");
    const state = S.state;
    const t = state.tournament;
    const mode = effectiveMode();
    const rows = computeBoard(state, mode);
    const coursePar = sum(t.pars);

    if (!state.players.length && !(teamFormat() && state.teams.length)) {
      el.innerHTML = `
        <div class="empty">
          <svg viewBox="0 0 64 64" aria-hidden="true"><path d="M20 8v48" stroke="currentColor" stroke-width="3" stroke-linecap="round"/><path d="M22 9l24 9-24 9z" fill="var(--gold)"/><ellipse cx="20" cy="56" rx="12" ry="3" fill="currentColor" opacity=".25"/></svg>
          <h2>The field is empty</h2>
          <p>Nobody has teed off yet. Be the first name on the board.</p>
          <a class="btn btn-gold" href="#/join">Join the Tournament</a>
        </div>`;
      return;
    }

    const teamsFirst = teamFormat();
    const unitWord = teamsFirst ? "team" : "player";
    el.innerHTML = `
      ${renderHighlights(rows, state)}
      ${boardCard({
        title: teamsFirst ? "Teams" : "Leaders",
        meta: `${FORMAT_LABELS[fmt()]} · Course par <strong>${coursePar}</strong> · ${rows.length} ${unitWord}${rows.length === 1 ? "" : "s"}`,
        rows, unitWord, showModes: !teamsFirst, withSkins: true,
      })}
      ${fmt() === "bestball" && state.players.length ? boardCard({
        title: "Players", meta: "Every player's own round", rows: computeBoard(state, mode, state.players), unitWord: "player", showModes: true,
      }) : ""}
      ${fmt() === "individual" && state.teams.length ? renderTeamTotals(state, mode) : ""}
      ${renderFeed(state)}
      ${renderLegend()}
    `;

    el.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => {
      S.mode = b.dataset.mode;
      store.set("lb.mode", S.mode);
      S.moves.clear();
      S.ranks = new Map(computeBoard(S.state, effectiveMode()).map((r) => [r.p.id, r.rank]));
      renderBoard();
    }));
    el.querySelectorAll("[data-sort]").forEach((b) => b.addEventListener("click", () => {
      const key = b.dataset.sort;
      S.sort = S.sort.key === key ? { key, dir: -S.sort.dir } : { key, dir: SORT_FIRST_DIR[key] };
      store.set("lb.sort", S.sort);
      renderBoard();
    }));
    el.querySelectorAll("[data-view-round]").forEach((b) => b.addEventListener("click", () => {
      S.viewRound = +b.dataset.viewRound;
      renderBoard();
    }));
    el.querySelectorAll("[data-sort-reset]").forEach((b) => b.addEventListener("click", () => {
      S.sort = { key: "topar", dir: 1 };
      store.set("lb.sort", S.sort);
      renderBoard();
    }));
    el.querySelectorAll("tr.row").forEach((tr) => {
      const toggle = () => {
        const id = tr.dataset.id;
        S.expanded.has(id) ? S.expanded.delete(id) : S.expanded.add(id);
        renderBoard();
      };
      tr.addEventListener("click", toggle);
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    });
    S.flash.clear();
  }

  // Sorting: tap a header to sort by it, tap again to flip. Pos shows the tournament position, except
  // when sorted by Skins, where it shows the skins ranking instead.
  const SORT_FIRST_DIR = { topar: 1, today: 1, thru: -1, skins: -1, tot: 1, name: 1 };

  function sortRows(rows, sort, skinsBy) {
    if (sort.key === "topar") return sort.dir === 1 ? rows : [...rows].sort((a, b) => (!a.thru !== !b.thru ? (a.thru ? -1 : 1) : 0) || (b.toPar - a.toPar) || a.p.name.localeCompare(b.p.name));
    const val = {
      thru: (r) => (roundCount() > 1 && r.thru ? r.cur * 1000 + r.rounds[r.cur].played : r.thru), // later round first
      today: (r) => (r.thru ? todayToPar(r, effectiveMode()) : null),
      tot: (r) => (r.thru ? r.total : null),
      skins: (r) => skinsBy?.get(r.p.id)?.skins ?? null,
      name: (r) => r.p.name.toLowerCase(),
    }[sort.key];
    if (!val) return rows;
    return [...rows].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x == null || y == null) return x == null && y == null ? 0 : x == null ? 1 : -1; // blanks always last
      const c = typeof x === "string" ? x.localeCompare(y) : x - y;
      return c * sort.dir || (a.rank ?? 999) - (b.rank ?? 999);
    });
  }

  function boardCard({ title, meta, rows, unitWord, showModes, withSkins }) {
    const t = S.state.tournament;
    const mode = effectiveMode();
    const coursePar = sum(t.pars);
    const Unit = unitWord[0].toUpperCase() + unitWord.slice(1);
    // Skins column: on the main board when the skins game is on (it ranks the same teams or players).
    const sk = withSkins && t.skins ? computeSkins(S.state) : null;
    const skinsBy = sk ? new Map(sk.standings.map((x) => [x.p.id, x])) : null;
    let sort = S.sort;
    if (sort.key === "skins" && !skinsBy) sort = { key: "topar", dir: 1 };
    const sorted = sortRows(rows, sort, skinsBy);
    const bySkins = sort.key === "skins";
    const head = (key, label, cls) => {
      const on = sort.key === key;
      const aria = on ? (sort.dir === 1 ? "ascending" : "descending") : "none";
      return `<th class="${cls} sortable${on ? " sorted" : ""}" scope="col" aria-sort="${aria}"><button type="button" data-sort="${key}">${label}${on ? `<i class="sort-arrow">${sort.dir === 1 ? "▲" : "▼"}</i>` : ""}</button></th>`;
    };
    const isDefault = sort.key === "topar" && sort.dir === 1;
    // Multi-day: hole-by-hole shows one round at a time (the latest being played unless picked).
    const multi = roundCount() > 1;
    const view = holeView(rows);
    const shown = multi ? roundLen() : holeCount();
    return `
      <div class="board-card">
        <div class="board-bar">
          <div>
            <h2 class="board-title">${title}</h2>
            <p class="board-meta">${meta}${t.locked ? ' · <span class="pill-locked">Final</span>' : ""}</p>
          </div>
          ${showModes && hasHandicaps() ? `
            <div class="seg" role="group" aria-label="Scoring mode">
              <button type="button" data-mode="gross" aria-pressed="${mode === "gross"}">Gross</button>
              <button type="button" data-mode="net" aria-pressed="${mode === "net"}">Net</button>
            </div>` : ""}
          ${multi ? `
            <div class="seg round-toggle" role="group" aria-label="Round shown hole by hole">
              ${Array.from({ length: roundCount() }, (_, k) => `<button type="button" data-view-round="${k}" aria-pressed="${k === view.round}">R${k + 1}</button>`).join("")}
            </div>` : ""}
        </div>
        ${rows.length ? `
        <div class="board-scroll">
          <table class="lb${shown > 18 ? " many" : ""}${shown > 27 ? " xmany" : ""}${multi ? " multi" : ""}">
            <thead>
              <tr>
                <th class="c-pos" scope="col">${bySkins ? '<span class="pos-skins">Skins<br>Pos</span>' : "Pos"}</th>
                ${head("name", Unit, "c-player")}
                ${head("topar", "To Par", "c-topar")}
                ${multi ? head("today", "Today", "c-today") : ""}
                ${head("thru", "Thru", "c-thru")}
                ${skinsBy ? head("skins", "Skins", "c-skins") : ""}
                ${viewNines(view, (k, a) => `${holeHeads(a, a + 9)}<th class="hc c-sub" scope="col">${NINE_LABELS[k]}</th>`)}
                ${multi ? Array.from({ length: roundCount() }, (_, k) => `<th class="c-rd" scope="col">R${k + 1}</th>`).join("") : ""}
                ${head("tot", mode === "net" && showModes ? "Net" : "Tot", "c-tot")}
                <th class="c-chev" aria-hidden="true"></th>
              </tr>
              <tr class="par-row">
                <td class="c-pos"></td><td class="c-player">Par</td><td class="c-topar"></td>${multi ? '<td class="c-today"></td>' : ""}<td class="c-thru"></td>${skinsBy ? '<td class="c-skins"></td>' : ""}
                ${viewNines(view, (k, a) => { const np = t.pars.slice(a, a + 9); return `${np.map((p) => `<td class="hc">${p}</td>`).join("")}<td class="hc c-sub">${sum(np)}</td>`; })}
                ${multi ? Array.from({ length: roundCount() }, (_, k) => `<td class="c-rd">${sum(t.pars.slice(k * roundLen(), (k + 1) * roundLen()))}</td>`).join("") : ""}
                <td class="c-tot">${coursePar}</td><td class="c-chev"></td>
              </tr>
            </thead>
            <tbody>
              ${sorted.map((r) => boardRow(r, t, { skinsBy, bySkins, view, mode })).join("")}
            </tbody>
          </table>
        </div>
        <p class="board-hint">Tap a ${unitWord} for the scorecard. Tap a column to sort.${isDefault ? "" : ` <button type="button" class="link-small" data-sort-reset>Reset sort</button>`}</p>` : `<p class="board-hint">${unitWord === "team" ? "No teams yet. The host sets them up on the admin page." : "No players yet."}</p>`}
      </div>`;
  }

  function renderTeamTotals(state, mode) {
    const totals = teamTotals(state, mode);
    return `
      <div class="board-card team-totals">
        <div class="board-bar"><div><h2 class="board-title">Team Totals</h2><p class="board-meta">Each team's players added together</p></div></div>
        <table class="lb sk-table">
          <thead><tr><th class="c-pos" scope="col">Pos</th><th class="c-player" scope="col">Team</th><th class="c-topar" scope="col">To Par</th><th class="c-tot" scope="col">Strokes</th></tr></thead>
          <tbody>
            ${totals.map((x, i) => {
              const rank = x.started ? totals.findIndex((o) => o.started && o.toPar === x.toPar) + 1 : null;
              const tied = x.started && totals.filter((o) => o.started && o.toPar === x.toPar).length > 1;
              return `<tr>
                <td class="c-pos">${rank ? (tied ? "T" : "") + rank : "–"}</td>
                <td class="c-player"><span class="pname">${esc(x.team.name)}</span><span class="members">${x.members.map((p) => esc(p.name)).join(", ") || "No players yet"}</span></td>
                <td class="c-topar"><span class="${toParClass(x.toPar, x.started > 0)}">${fmtToPar(x.toPar, x.started > 0)}</span></td>
                <td class="c-tot">${x.started ? x.strokes : ""}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`;
  }

  // The holes shown hole by hole: all of them for a single round, or one round of a multi-day event.
  function holeView(rows) {
    if (roundCount() === 1) return { round: 0, start: 0, len: holeCount() };
    const latest = Math.max(0, ...rows.filter((r) => r.thru).map((r) => r.cur));
    const round = Math.min(S.viewRound ?? latest, roundCount() - 1);
    return { round, start: round * roundLen(), len: roundLen() };
  }
  // fn(k, firstHoleIndex) for each nine in the view; k numbers the nines within the round (Out, In, ...).
  const viewNines = (view, fn) => Array.from({ length: view.len / 9 }, (_, k) => fn(k, view.start + 9 * k)).join("");

  const ninesHtml = (fn) => Array.from({ length: nineCount() }, (_, k) => fn(k)).join("");

  function holeHeads(a, b) {
    let h = "";
    for (let i = a; i < b; i++) h += `<th class="hc${i % 9 === 8 && i < holeCount() - 1 ? " nine" : ""}" scope="col">${holeNo(i)}</th>`;
    return h;
  }

  function boardRow(r, t, { skinsBy = null, bySkins = false, view = null, mode = effectiveMode() } = {}) {
    const multi = roundCount() > 1;
    view ||= { round: 0, start: 0, len: holeCount() };
    const p = r.p;
    const sk = skinsBy?.get(p.id);
    const pos = bySkins ? (sk?.skins ? sk.pos : "–") : r.pos;
    const open = S.expanded.has(p.id);
    const move = S.moves.get(p.id);
    const moveHtml = move
      ? `<span class="move ${move > 0 ? "up" : "down"}" title="${move > 0 ? "Up" : "Down"} ${Math.abs(move)}">${move > 0 ? "▲" : "▼"}${Math.abs(move)}</span>`
      : "";
    const mine = S.devicePlayers.some((d) => d.id === p.id || p.members?.some((m) => m.id === d.id));
    const cells = (a, b) => {
      let h = "";
      for (let i = a; i < b; i++) {
        const s = p.scores[i];
        h += `<td class="hc">${s == null ? '<span class="dash"></span>' : `<span class="sc ${scoreClass(s, t.pars[i])}">${s}</span>`}</td>`;
      }
      return h;
    };
    const cols = 4 + (multi ? 1 + roundCount() : 0) + (skinsBy ? 1 : 0) + view.len + view.len / 9 + 2;
    return `
      <tr class="row${open ? " open" : ""}${S.flash.has(p.id) ? " flash" : ""}${r.thru === holeCount() ? " finished" : ""}" data-id="${p.id}" tabindex="0" aria-expanded="${open}">
        <td class="c-pos">${esc(pos)}${bySkins ? "" : moveHtml}</td>
        <td class="c-player"><div class="unit">
          ${p.isTeam ? crest(p.id) : ""}
          <div class="unit-txt">
            <span class="pname-line"><span class="pname">${esc(p.name)}</span>${mine ? '<span class="you">You</span>' : ""}${hcp(p) != null ? `<span class="hcp">${p.handicap}</span>` : ""}</span>
            ${p.isTeam ? `<span class="members">${p.members.map((m) => esc(m.name)).join(", ") || "No players yet"}</span>` : ""}
          </div>
        </div></td>
        <td class="c-topar"><span class="${toParClass(r.toPar, r.thru > 0)}">${fmtToPar(r.toPar, r.thru > 0)}</span></td>
        ${multi ? `<td class="c-today"><span class="${toParClass(todayToPar(r, mode), r.thru > 0)}">${fmtToPar(todayToPar(r, mode), r.thru > 0)}</span></td>` : ""}
        <td class="c-thru">${thruLabel(r)}</td>
        ${skinsBy ? `<td class="c-skins">${sk ? fmtSkins(sk.skins) : "–"}</td>` : ""}
        ${viewNines(view, (k, a) => `${cells(a, a + 9)}<td class="hc c-sub">${r.nines[a / 9] ?? ""}</td>`)}
        ${multi ? r.rounds.map((rd) => `<td class="c-rd${rd.done ? "" : " partial"}">${rd.played ? rd.gross : ""}</td>`).join("") : ""}
        <td class="c-tot">${r.thru ? r.total : ""}</td>
        <td class="c-chev" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></td>
      </tr>
      ${open ? `<tr class="detail"><td colspan="${cols}">${scorecard(p, t, r)}</td></tr>` : ""}`;
  }

  function scorecard(p, t, r) {
    const st = r || playerStats(p, t);
    const half = (a, b, label) => {
      const holes = [], pars = [], scores = [], putts = [];
      const showPutts = puttsOn() && p.putts.some((x) => x != null);
      for (let i = a; i < b; i++) {
        holes.push(`<th>${holeNo(i)}</th>`);
        pars.push(`<td>${t.pars[i]}</td>`);
        const s = p.scores[i];
        const dots = strokesAt(hcp(p), t, i);
        scores.push(`<td>${s == null ? '<span class="dash"></span>' : `<span class="sc ${scoreClass(s, t.pars[i])}">${s}</span>`}${dots > 0 ? `<i class="dots" title="${dots} handicap stroke${dots > 1 ? "s" : ""}">${"•".repeat(dots)}</i>` : ""}</td>`);
        putts.push(`<td>${p.putts[i] ?? ""}</td>`);
      }
      const played = p.scores.slice(a, b).filter((x) => x != null);
      return `
        <table class="card">
          <tr class="card-hole"><th scope="row">Hole</th>${holes.join("")}<th>${label}</th></tr>
          <tr class="card-par"><th scope="row">Par</th>${pars.join("")}<td>${sum(t.pars.slice(a, b))}</td></tr>
          <tr class="card-score"><th scope="row">Score</th>${scores.join("")}<td><strong>${played.length ? sum(played) : ""}</strong></td></tr>
          ${showPutts ? `<tr class="card-putts"><th scope="row">Putts</th>${putts.join("")}<td>${sum(p.putts.slice(a, b).filter((x) => x != null)) || ""}</td></tr>` : ""}
        </table>`;
    };
    const hcpNote = hcp(p) != null
      ? `<span><b>${fmtToPar(st.toParN, st.thru > 0)}</b> net</span><span><b>${fmtToPar(st.toParG, st.thru > 0)}</b> gross</span>`
      : `<span><b>${fmtToPar(st.toParG, st.thru > 0)}</b> to par</span>`;
    return `
      <div class="scorecard">
        <div class="card-summary">
          ${p.isTeam ? `<span>${fmt() === "bestball" ? "Best ball of" : "Scramble:"} <b>${p.members.map((m) => esc(m.name)).join(", ") || "no players yet"}</b></span>` : ""}
          ${hcpNote}
          <span><b>${st.thru ? st.gross : "–"}</b> strokes</span>
          <span><b>${st.birdies}</b> birdie${st.birdies === 1 ? "" : "s"} or better</span>
          ${st.putts != null ? `<span><b>${st.putts}</b> putts</span>` : ""}
        </div>
        ${roundCount() > 1
          ? Array.from({ length: roundCount() }, (_, rn) => {
              const rd = st.rounds[rn], a0 = rn * roundLen();
              return `<div class="card-round">
                <h4>Round ${rn + 1}${rd.played ? ` <span>${rd.gross} · <b class="${toParClass(rd.toPar)}">${fmtToPar(rd.toPar)}</b>${rd.done ? "" : ` thru ${rd.played}`}</span>` : ` <span>not started</span>`}</h4>
                <div class="card-scroll">${Array.from({ length: roundLen() / 9 }, (_, k) => half(a0 + 9 * k, a0 + 9 * k + 9, NINE_LABELS[k])).join("")}</div>
              </div>`;
            }).join("")
          : `<div class="card-scroll">${ninesHtml((k) => half(9 * k, 9 * k + 9, NINE_LABELS[k]))}</div>`}
      </div>`;
  }

  function renderHighlights(rows, state) {
    const t = state.tournament;
    const leaders = rows.filter((r) => r.rank === 1);
    const started = rows.filter((r) => r.thru);
    const finished = rows.filter((r) => r.thru === holeCount()).length;
    let birdies = 0, eagles = 0;
    const holeDiff = Array.from({ length: holeCount() }, () => ({ total: 0, n: 0 }));
    for (const p of fmt() === "scramble" ? rows.map((r) => r.p) : state.players) {
      p.scores.forEach((s, i) => {
        if (s == null) return;
        const d = s - t.pars[i];
        if (d === -1) birdies++;
        if (d <= -2) eagles++;
        holeDiff[i].total += d;
        holeDiff[i].n++;
      });
    }
    let toughest = null;
    holeDiff.forEach((h, i) => {
      if (!h.n) return;
      const avg = h.total / h.n;
      if (!toughest || avg > toughest.avg) toughest = { hole: holeLabel(i), avg };
    });
    const leaderText = !started.length
      ? "Waiting to tee off"
      : leaders.length > 1 ? `${leaders.length}\u2011way tie` : esc(leaders[0].p.name);
    const leadCrest = started.length && leaders.length === 1 && leaders[0].p.isTeam ? crest(leaders[0].p.id) : "";
    const toGo = rows.length - started.length;
    return `
      <div class="ribbon ribbon-board">
        <div class="rb rb-lead">
          <span class="rb-label">Leader</span>
          <span class="rb-lead-name">${leadCrest}<span>${leaderText}</span></span>
          ${started.length ? `<span class="rb-big ${toParClass(leaders[0].toPar)}">${fmtToPar(leaders[0].toPar)}</span>` : ""}
        </div>
        <div class="rb">
          <span class="rb-label">On course</span>
          <span class="rb-num">${started.length - finished}</span>
          <span class="rb-foot">${finished} in${toGo ? ` · ${toGo} to go` : ""}</span>
        </div>
        <div class="rb">
          <span class="rb-label">Birdies</span>
          <span class="rb-num tp-under">${birdies}</span>
          <span class="rb-foot">${eagles ? `+${eagles} eagle${eagles > 1 ? "s" : ""}` : "field total"}</span>
        </div>
        <div class="rb">
          <span class="rb-label"><span class="lg-only">Toughest hole</span><span class="sm-only">Toughest</span></span>
          <span class="rb-num">${toughest ? toughest.hole : "–"}</span>
          <span class="rb-foot">${toughest ? `${fmtAvg(toughest.avg)} avg` : "no scores yet"}</span>
        </div>
      </div>`;
  }

  // Course ticker: one panel, hairline rows, a traditional score mark per shot.
  function tickerRow(e) {
    const d = e.score - e.par;
    const cls = e.score === 1 || d <= -2 ? "ev-great" : d === -1 ? "ev-good" : d >= 2 ? "ev-bad" : "";
    const verb = d === -1 ? "birdied" : d === 0 ? "parred" : `made ${resultName(e.score, e.par).toLowerCase()} on`;
    const hole = roundCount() > 1 && e.hole < holeCount() ? `${holeNo(e.hole)} <span class="ev-rd">R${roundOf(e.hole) + 1}</span>` : e.hole + 1;
    return `<li class="${cls}">
      <span class="tk-mark"><span class="sc ${scoreClass(e.score, e.par)}">${e.score}</span></span>
      ${crest(e.playerId, "sm")}
      <span class="ev-text"><b>${esc(e.name)}</b> ${verb} <span class="nowrap">No. ${hole}</span></span>
      <time data-ts="${e.ts}">${timeAgo(e.ts)}</time>
    </li>`;
  }

  function renderFeed(state, n = 8) {
    if (!state.events.length) return "";
    return `
      <section class="ticker" aria-label="Latest from the course">
        <header class="ticker-head"><h3>Latest from the course</h3><span class="ticker-live"><i></i>Live</span></header>
        <ol>${state.events.slice(0, n).map(tickerRow).join("")}</ol>
      </section>`;
  }

  function renderLegend() {
    return `
      <div class="legend" aria-label="Score key">
        <span><span class="sc sc-eagle">3</span>Eagle or better</span>
        <span><span class="sc sc-birdie">3</span>Birdie</span>
        <span><span class="sc sc-par">4</span>Par</span>
        <span><span class="sc sc-bogey">5</span>Bogey</span>
        <span><span class="sc sc-double">6</span>Double+</span>
      </div>`;
  }

  // ----- Skins -----
  // Lowest score on a hole wins a skin. A hole is settled once everyone playing (anyone with a score)
  // has posted it, or when the host locks the board. Ties either carry the skin to the next hole or
  // give each tied player a skin, per the host's setting. Net scores are used when handicaps are on.
  function computeSkins(state) {
    const t = state.tournament;
    const n = t.pars.length;
    const net = handicapsOn();
    const ties = ["point", "split"].includes(t.skinsTies) ? t.skinsTies : "carry";
    const carryMode = ties === "carry";
    const add = (id, x) => totals.set(id, Math.round((totals.get(id) + x) * 1e9) / 1e9); // keeps ⅓ + ⅓ + ⅓ exactly 1
    const field = boardUnits(state).filter((p) => p.scores.some((x) => x != null));
    const scoreOf = (p, i) => p.scores[i] - (net ? strokesAt(hcp(p), t, i) : 0);
    const totals = new Map(field.map((p) => [p.id, 0]));

    const holes = [];
    let carry = 0;
    let blocked = false; // carry mode: an unsettled hole means later holes' values aren't known yet
    for (let i = 0; i < n; i++) {
      const posted = field.filter((p) => p.scores[i] != null);
      if (!posted.length) {
        holes.push({ i, status: "open", worth: carryMode && !blocked && !t.locked ? 1 + carry : 1 });
        if (carryMode && !t.locked) blocked = true; // once the board is final, unplayed holes don't hold anything up
        continue;
      }
      const low = Math.min(...posted.map((p) => scoreOf(p, i)));
      const leaders = posted.filter((p) => scoreOf(p, i) === low);
      const settled = field.length >= 2 && (posted.length === field.length || t.locked);
      if (!settled) {
        holes.push({ i, status: "live", leaders, low, posted: posted.length, of: field.length, worth: carryMode && !blocked ? 1 + carry : 1 });
        if (carryMode) blocked = true;
        continue;
      }
      if (carryMode && blocked) { holes.push({ i, status: "waiting", leaders, low }); continue; }
      const value = carryMode ? 1 + carry : 1;
      if (leaders.length === 1) {
        add(leaders[0].id, value);
        holes.push({ i, status: "won", leaders, low, value });
        carry = 0;
      } else if (carryMode) {
        holes.push({ i, status: "carry", leaders, low, value });
        carry = value;
      } else {
        // Tied for low: a whole skin each, or the one skin shared equally.
        const each = ties === "split" ? 1 / leaders.length : 1;
        leaders.forEach((p) => add(p.id, each));
        holes.push({ i, status: "split", leaders, low, value: 1, each });
      }
    }
    const standings = field
      .map((p) => ({ p, skins: totals.get(p.id) }))
      .sort((a, b) => b.skins - a.skins || a.p.name.localeCompare(b.p.name));
    standings.forEach((r) => { r.rank = standings.findIndex((o) => o.skins === r.skins) + 1; });
    standings.forEach((r) => { r.pos = (standings.filter((o) => o.skins === r.skins).length > 1 ? "T" : "") + r.rank; });
    const settledAll = !blocked && holes.every((h) => h.status !== "open" && h.status !== "live");
    return { holes, standings, carry: carryMode && !blocked ? carry : 0, carryMode, ties, net, field, settledAll };
  }

  // Skins can be fractional when tied sides split one: 1.5 shows as 1½.
  function fmtSkins(x) {
    const whole = Math.floor(x + 1e-9);
    const frac = x - whole;
    if (frac < 0.005) return String(whole);
    const glyph = [[1 / 2, "½"], [1 / 3, "⅓"], [2 / 3, "⅔"], [1 / 4, "¼"], [3 / 4, "¾"], [1 / 6, "⅙"], [5 / 6, "⅚"]].find(([v]) => Math.abs(frac - v) < 0.005);
    return glyph ? `${whole || ""}${glyph[1]}` : x.toFixed(2);
  }
  const TIE_LABELS = { carry: "Ties carry over", point: "Ties: whole skin each", split: "Ties: skin split equally" };

  const nameList = (ps) => ps.map((p) => `<b>${esc(p.name)}</b>`).join(", ");

  function skinsRules(sk) {
    return `${teamFormat() ? "Team vs team: the lowest team" : "Lowest"} ${sk.net ? "net " : ""}score on a hole wins a skin. ${sk.carryMode
      ? "Ties carry the skin over to the next hole."
      : sk.ties === "split"
        ? `Ties: the ${teamFormat() ? "teams" : "players"} tied for the low score split the skin equally.`
        : `Ties: every ${teamFormat() ? "team" : "player"} tied for the low score gets a whole skin.`} A hole is settled once every ${teamFormat() ? "team" : "player"} playing has posted it.`;
  }

  // Skins matrix: every hole of one round at a glance (winner's crest and value, carries, live holes).
  function skinsMatrix(sk, rd) {
    const t = S.state.tournament, len = roundLen();
    const holes = sk.holes.slice(rd * len, (rd + 1) * len);
    const cell = (h) => {
      let body = "", cls = h.status;
      switch (h.status) {
        case "won": body = `${crest(h.leaders[0].id, "xs")}<b class="skc-v">+${h.value}</b>`; if (h.value > 1) cls += " big"; break;
        case "split": body = `<span class="skc-crests">${h.leaders.slice(0, 3).map((p) => crest(p.id, "xs")).join("")}</span><b class="skc-v">+${fmtSkins(h.each)}</b>`; break;
        case "carry": body = `<span class="skc-carry" title="Tied, carries over">→</span><small class="skc-n">${h.value}</small>`; break;
        case "live": body = `<span class="skc-live">Live</span>${h.worth > 1 ? `<small class="skc-n">×${h.worth}</small>` : ""}`; break;
        case "waiting": body = `<span class="skc-wait">···</span>`; break;
        default: body = h.worth > 1 ? `<small class="skc-n worth">×${h.worth}</small>` : `<span class="skc-dash"></span>`;
      }
      return `<div class="skc skc-${cls}" title="Hole ${holeLabel(h.i)}"><span class="skc-h">${holeNo(h.i)}</span><span class="skc-p">Par ${t.pars[h.i]}</span><span class="skc-body">${body}</span></div>`;
    };
    return Array.from({ length: len / 9 }, (_, k) => holes.slice(k * 9, k * 9 + 9))
      .map((n, k) => `<div class="sk-nine"><span class="sk-nine-label">${NINE_LABELS[k]}</span><div class="sk-row">${n.map(cell).join("")}</div></div>`).join("");
  }

  function renderSkins() {
    const el = $("#view-skins");
    const t = S.state.tournament;
    const sk = computeSkins(S.state);
    if (sk.field.length < 2) {
      el.innerHTML = `
        <div class="empty">
          <h2>Skins</h2>
          <p>${skinsRules(sk)}</p>
          <p>The skins game starts once at least two ${teamFormat() ? "teams" : "players"} have posted a score.</p>
        </div>`;
      return;
    }
    const mine = new Set(S.devicePlayers.map((d) => d.id));
    const isMine = (u) => mine.has(u.id) || (u.members || []).some((m) => mine.has(m.id));
    const multi = roundCount() > 1, len = roundLen();
    // Round shown: the one in play (first hole not yet settled), unless the viewer picked one.
    const inPlay = sk.holes.findIndex((h) => h.status !== "won" && h.status !== "carry" && h.status !== "split");
    const rd = Math.min(S.skinsRound ?? (inPlay < 0 ? roundCount() - 1 : roundOf(inPlay)), roundCount() - 1);
    const holes = sk.holes.slice(rd * len, (rd + 1) * len);
    const settled = sk.holes.filter((h) => ["won", "carry", "split"].includes(h.status)).length;
    const next = sk.holes.find((h) => h.status === "live" || h.status === "open");
    const names = (ls) => ls.map((p) => `<b>${esc(p.name)}</b>`).join(", ");

    // The ledger: one line per hole that has been played (plus the next one if a pot rides on it).
    const ledgerRow = (h) => {
      let text, badge, cls = h.status;
      switch (h.status) {
        case "won":
          text = `${crest(h.leaders[0].id, "sm")}<span>${names(h.leaders)} wins with ${h.low}${h.value > 1 ? ` <span class="muted-inline">· ${h.value - 1} carried in</span>` : ""}</span>`;
          badge = `<span class="sk-badge won">+${h.value}</span>`;
          if (h.value > 1) cls += " big";
          break;
        case "carry":
          text = `<span>Tied at ${h.low}: ${names(h.leaders)}</span>`;
          badge = `<span class="sk-badge carry">${h.value} →</span>`;
          break;
        case "split":
          text = `<span>Tied at ${h.low}: ${names(h.leaders)} ${h.each < 1 ? "split it" : "each get one"}</span>`;
          badge = `<span class="sk-badge won">+${fmtSkins(h.each)} ea</span>`;
          break;
        case "live":
          text = `<span>${h.leaders.length > 1 ? `Tied at ${h.low} so far` : `${names(h.leaders)} leads with ${h.low}`} <span class="muted-inline">· ${h.posted}/${h.of} posted</span></span>`;
          badge = `<span class="sk-badge live">Live${h.worth > 1 ? ` · ${h.worth}` : ""}</span>`;
          break;
        case "waiting":
          text = `<span>${h.leaders.length > 1 ? `Tied at ${h.low}` : `${names(h.leaders)} low with ${h.low}`} <span class="muted-inline">· settles after earlier holes</span></span>`;
          badge = `<span class="sk-badge">Waiting</span>`;
          break;
        default:
          text = `<span class="muted-inline">Up next</span>`;
          badge = `<span class="sk-badge carry">Worth ${h.worth}</span>`;
      }
      return `<li class="sk-${cls}"><span class="sk-no"><b>${holeNo(h.i)}</b><small>P${t.pars[h.i]}</small></span><span class="sk-text">${text}</span>${badge}</li>`;
    };
    const played = holes.filter((h) => h.status !== "open" || h.worth > 1);

    el.innerHTML = `
      <div class="skins">
        <div class="board-card">
          <div class="board-bar">
            <div>
              <h2 class="board-title">Skins</h2>
              <p class="board-meta">${TIE_LABELS[sk.ties]}${sk.net ? " · Net scores" : ""}${t.locked ? ' · <span class="pill-locked">Final</span>' : ""}</p>
            </div>
            ${multi ? `<div class="seg" role="group" aria-label="Round">${Array.from({ length: roundCount() }, (_, k) => `<button type="button" data-skins-round="${k}" aria-pressed="${k === rd}">R${k + 1}</button>`).join("")}</div>` : ""}
          </div>
          <table class="lb sk-table">
            <thead><tr><th class="c-pos" scope="col">Pos</th><th class="c-player" scope="col">${teamFormat() ? "Team" : "Player"}</th><th class="c-tot" scope="col">Skins</th></tr></thead>
            <tbody>
              ${sk.standings.map((r) => `
                <tr class="${r.skins ? "" : "sk-zero"}">
                  <td class="c-pos">${r.skins ? esc(r.pos) : "–"}</td>
                  <td class="c-player"><div class="unit">${crest(r.p.id)}<span class="pname">${esc(r.p.name)}</span>${isMine(r.p) ? '<span class="you">You</span>' : ""}</div></td>
                  <td class="c-tot">${fmtSkins(r.skins)}</td>
                </tr>`).join("")}
            </tbody>
          </table>
          <div class="sk-pot">
            <div><span class="sk-pot-label">${sk.carryMode ? "Carryover pot" : "Ties"}</span><b class="${sk.carry ? "hot" : ""}">${sk.carryMode ? (sk.carry ? `${sk.carry} skin${sk.carry > 1 ? "s" : ""}` : "Empty") : sk.ties === "split" ? "Split" : "Skin each"}</b></div>
            <div><span class="sk-pot-label">Settled</span><b>${settled}<small>/${sk.holes.length}</small></b></div>
            <div><span class="sk-pot-label">${t.locked ? "Status" : "Next skin"}</span><b>${t.locked ? "Final" : next ? `${holeLabel(next.i)}${next.worth > 1 ? ` <small>×${next.worth}</small>` : ""}` : "Done"}</b></div>
          </div>
        </div>

        <section class="sk-matrix" aria-label="Skins by hole, round ${rd + 1}">
          <header class="sk-matrix-head"><h3>${multi ? `Round ${rd + 1}` : "Hole by hole"}</h3><span class="sk-key"><i class="k-won"></i>Won <i class="k-carry"></i>Carry <i class="k-live"></i>Live</span></header>
          ${skinsMatrix(sk, rd)}
        </section>

        <section class="ticker sk-ledger" aria-label="Skins ledger">
          <header class="ticker-head"><h3>Ledger${multi ? ` · Round ${rd + 1}` : ""}</h3><span class="ticker-live">${played.filter((h) => h.status === "won" || h.status === "split").length} won</span></header>
          ${played.length ? `<ol>${played.map(ledgerRow).join("")}</ol>` : `<p class="sk-empty">No holes played${multi ? " this round" : ""} yet.</p>`}
        </section>
        <p class="muted sk-rules">${skinsRules(sk)}</p>
      </div>`;
    el.querySelectorAll("[data-skins-round]").forEach((b) => b.addEventListener("click", () => { S.skinsRound = +b.dataset.skinsRound; renderSkins(); }));
  }

  // ----- Round recap -----
  // Team colors live in CSS (--team-N on cream, --team-N-dk on dark green, --team-N-on for text on a
  // team-colored fill), so the chart, legend, tooltip, tables and badges all share one source.
  // Slots follow the order teams were created; a team keeps its color everywhere.
  const TEAM_SLOTS = 8;
  const teamSlot = (state, id) => Math.max(0, boardUnits(state).findIndex((u) => u.id === id)) % TEAM_SLOTS;
  const teamVar = (slot, kind = "") => `var(--team-${slot + 1}${kind})`;
  // Team crests: a shield in the team's color with a two-letter monogram (EA, BB, SA...). Monograms
  // are unique across the field: initials for two-word names, else the first two letters, with
  // fallbacks when two teams would share one.
  const monoOf = (name) => {
    const w = String(name).trim().split(/\s+/).filter(Boolean);
    return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || "?").slice(0, 2)).toUpperCase();
  };
  function monograms(state) {
    const units = boardUnits(state), used = new Set(), out = new Map();
    units.forEach((u, k) => {
      const n = String(u.name).trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || "X";
      const tries = [monoOf(u.name), n[0] + (n[n.length - 1] || ""), n.slice(0, 1) + n.slice(2, 3), n[0] + String(k + 1)];
      const m = tries.find((x) => x.length === 2 && !used.has(x)) || tries[0];
      used.add(m); out.set(u.id, m);
    });
    return out;
  }
  // id may be a board unit (team, or player in individual play) or a player on a team.
  function crest(id, size = "") {
    const units = boardUnits(S.state);
    let u = units.find((x) => x.id === id);
    if (!u) { const pl = S.state.players.find((x) => x.id === id); u = pl?.teamId && units.find((x) => x.id === pl.teamId); }
    if (!u) return "";
    const slot = teamSlot(S.state, u.id);
    return `<span class="crest${size ? ` crest-${size}` : ""}" style="--c:${teamVar(slot)};--on:${teamVar(slot, "-on")}" aria-hidden="true">${monograms(S.state).get(u.id)}</span>`;
  }
  const teamDot = (id) => crest(id, "sm");

  // Rounds someone has finished (or every round once the board is final): those get a recap.
  function recapRounds(state) {
    const units = boardUnits(state).filter((u) => u.scores.some((x) => x != null));
    if (!units.length) return [];
    const nr = state.tournament.rounds || 1, len = state.tournament.pars.length / nr;
    return Array.from({ length: nr }, (_, k) => k).filter((k) =>
      state.tournament.locked ? units.some((u) => u.scores.slice(k * len, (k + 1) * len).some((x) => x != null))
        : units.some((u) => u.scores.slice(k * len, (k + 1) * len).every((x) => x != null)));
  }

  function computeRecap(state, rd) {
    const t = state.tournament, len = roundLen(), a = rd * len;
    const units = boardUnits(state).filter((u) => u.scores.some((x) => x != null));
    const slot = (u) => teamSlot(state, u.id);
    const toParThrough = (u, end) => u.scores.slice(0, end).reduce((s, x, i) => s + (x == null ? 0 : x - t.pars[i]), 0);
    // The race: each unit's running tournament score, hole by hole through this round.
    const series = units.map((u) => {
      let v = toParThrough(u, a);
      const pts = [{ h: 0, v }];
      for (let j = 0; j < len; j++) {
        const x = u.scores[a + j];
        if (x == null) continue;
        v += x - t.pars[a + j];
        pts.push({ h: j + 1, v });
      }
      return { u, pts, slot: slot(u), color: teamVar(slot(u)), dark: teamVar(slot(u), "-dk"), end: pts[pts.length - 1] };
    }).filter((s) => s.pts.length > 1);
    // Lead changes: the sole leader after a hole differs from the last sole leader.
    const changes = []; let lastLeader = null;
    for (let h = 1; h <= len; h++) {
      const at = series.map((s) => ({ s, p: s.pts.find((p) => p.h === h) })).filter((x) => x.p);
      if (at.length < 2) continue;
      const best = Math.min(...at.map((x) => x.p.v));
      const leaders = at.filter((x) => x.p.v === best);
      if (leaders.length !== 1) continue;
      const id = leaders[0].s.u.id;
      if (lastLeader && id !== lastLeader) changes.push({ h, s: leaders[0].s, v: best });
      lastLeader = id;
    }
    // Round stats per unit, and for the field.
    const rows = units.map((u) => {
      const sc = u.scores.slice(a, a + len), pr = t.pars.slice(a, a + len);
      const played = sc.filter((x) => x != null).length;
      const c = { u, played, gross: 0, toPar: 0, eagles: 0, birdies: 0, pars: 0, bogeys: 0, worse: 0, color: teamVar(slot(u)) };
      sc.forEach((x, j) => {
        if (x == null) return;
        const d = x - pr[j];
        c.gross += x; c.toPar += d;
        if (x === 1 || d <= -2) c.eagles++; else if (d === -1) c.birdies++; else if (d === 0) c.pars++; else if (d === 1) c.bogeys++; else c.worse++;
      });
      c.after = toParThrough(u, a + len);
      return c;
    }).filter((c) => c.played);
    const field = rows.reduce((f, c) => ({ eagles: f.eagles + c.eagles, birdies: f.birdies + c.birdies, bogeys: f.bogeys + c.bogeys + c.worse }), { eagles: 0, birdies: 0, bogeys: 0 });
    // Holes by how they played (average to par across the field).
    const holes = Array.from({ length: len }, (_, j) => {
      const xs = units.map((u) => u.scores[a + j]).filter((x) => x != null);
      return xs.length ? { j, par: t.pars[a + j], avg: xs.reduce((s, x) => s + x - t.pars[a + j], 0) / xs.length, n: xs.length } : null;
    }).filter(Boolean);
    // Only holes that actually played over (or under) par make these lists.
    const toughest = holes.filter((hh) => hh.avg > 0).sort((x, y) => y.avg - x.avg).slice(0, 3);
    const easiest = holes.filter((hh) => hh.avg < 0).sort((x, y) => x.avg - y.avg).slice(0, 3);
    const shots = [];
    units.forEach((u) => u.scores.slice(a, a + len).forEach((x, j) => {
      if (x != null && (x === 1 || x - t.pars[a + j] <= -2)) shots.push({ u, j, x, par: t.pars[a + j] });
    }));
    const standings = [...rows].sort((x, y) => x.after - y.after);
    const done = rows.filter((c) => c.played === len);
    const low = done.length ? done.reduce((m, c) => (c.gross < m.gross ? c : m)) : null;
    return { rd, len, series, changes, rows, field, toughest, easiest, shots, standings, low, finished: done.length, total: rows.length };
  }

  // Smooth curve through the points that never overshoots between holes (monotone cubic, as d3's
  // curveMonotoneX): flat stretches stay flat, and a score only moves where it actually changed.
  function monotonePath(pts) {
    const n = pts.length;
    if (n < 2) return "";
    if (n === 2) return `M${pts[0].x},${pts[0].y}L${pts[1].x},${pts[1].y}`;
    const dx = [], m = [], t = [];
    for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1].x - pts[i].x; m[i] = (pts[i + 1].y - pts[i].y) / dx[i]; }
    t[0] = m[0]; t[n - 1] = m[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (m[i - 1] * m[i] <= 0) t[i] = 0;
      else { const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1]; t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]); }
    }
    let d = `M${pts[0].x},${pts[0].y}`;
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      d += `C${pts[i].x + h},${pts[i].y + t[i] * h},${pts[i + 1].x - h},${pts[i + 1].y - t[i + 1] * h},${pts[i + 1].x},${pts[i + 1].y}`;
    }
    return d;
  }

  // The race: each team's running score hole by hole, better scores at the top.
  function raceChart(rc, width, height) {
    const W = Math.max(300, Math.round(width)), narrow = W < 520, H = height ? Math.max(200, Math.round(height)) : narrow ? 290 : 340;
    // The strokes race plots to-par (lower is better, at the top); the skins race plots skins won
    // (higher is better, also at the top). rc.fmt and rc.high switch between them.
    const F = rc.fmt || fmtToPar, up = !!rc.high, k = rc.key || "";
    // Phones: the legend pills above carry full names, so finish badges shrink to a monogram + score
    // (score only if two monograms would collide) and never truncate against the card edge.
    // Wider screens get full names (up to 22 characters) with room reserved on the right for them.
    const monos = monograms(S.state);
    const badgeName = (s) => (!narrow ? (s.u.name.length > 22 ? s.u.name.slice(0, 21) + "…" : s.u.name) : monos.get(s.u.id) || "");
    const pillW = (s) => { const n = badgeName(s); return Math.round(((n ? n.length + 1 : 0) + F(s.end.v).length) * (narrow ? 7 : 7.4) + (narrow ? 18 : 26)); };
    const m = { l: 34, r: Math.min(narrow ? 92 : Math.round(W * 0.3), Math.max(...rc.series.map(pillW), narrow ? 36 : 60) + (narrow ? 22 : 18)), t: 26, b: 34 };
    const pw = W - m.l - m.r, ph = H - m.t - m.b;
    const vs = rc.series.flatMap((s) => s.pts.map((p) => p.v));
    let lo = Math.min(0, ...vs), hi = Math.max(0, ...vs);
    if (up) { lo = 0; hi = Math.max(3, hi); } else if (hi - lo < 4) { hi += 2; lo -= 2; }
    lo -= 0.35; hi += 0.35; // breathing room so lanes and rings don't touch the edges
    const x = (h) => m.l + (h / rc.len) * pw;
    const y = (v) => m.t + ((up ? hi - v : v - lo) / (hi - lo)) * ph;
    // Tie lanes: each team runs on its own fixed lane, a couple of pixels off the true score (by team
    // order), for the whole chart. Teams level with each other run side by side instead of covering
    // each other, and because a team's offset never changes, a steady streak stays dead flat however
    // many teams cross or join its score along the way.
    const laneGap = rc.series.length > 4 ? 1.6 : 2.25;
    const order = [...rc.series].sort((a, b) => a.slot - b.slot).map((s) => s.u.id);
    const laneOf = new Map(order.map((id, k) => [id, (k - (order.length - 1) / 2) * laneGap]));
    const py = (s, p) => y(p.v) + laneOf.get(s.u.id);
    // Grid: hairlines, a firmer even-par line, red under-par labels, the turn, a tick for every hole.
    const step = hi - lo > 16 ? 5 : hi - lo > 8 ? 2 : 1;
    let grid = "";
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      grid += `<line class="rc-grid${v === 0 ? " rc-par" : ""}" x1="${m.l}" x2="${m.l + pw}" y1="${y(v)}" y2="${y(v)}"/>`;
      grid += `<text class="rc-tick${!up && v < 0 ? " under" : ""}" x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end">${F(v)}</text>`;
    }
    for (let k = 9; k < rc.len; k += 9) {
      grid += `<line class="rc-turn" x1="${x(k)}" x2="${x(k)}" y1="${m.t - 6}" y2="${m.t + ph}"/><text class="rc-turn-label" x="${x(k)}" y="${m.t - 10}" text-anchor="middle">Turn</text>`;
    }
    if (rc.len === 18) grid += `<text class="rc-nine" x="${x(4.5)}" y="${m.t - 10}" text-anchor="middle">Front 9</text><text class="rc-nine" x="${x(13.5)}" y="${m.t - 10}" text-anchor="middle">Back 9</text>`;
    for (let h = 1; h <= rc.len; h++) grid += `<line class="rc-htick" x1="${x(h)}" x2="${x(h)}" y1="${m.t + ph}" y2="${m.t + ph + 4}"/>`;
    const every = rc.len <= 9 ? 1 : 3;
    grid += `<text class="rc-xlabel" x="${x(0)}" y="${H - 12}" text-anchor="middle">${rc.rd > 0 ? `R${rc.rd}` : "Start"}</text>`;
    for (let h = every; h <= rc.len; h += every) grid += `<text class="rc-xlabel" x="${x(h)}" y="${H - 12}" text-anchor="middle">${h}</text>`;
    // The sole leader at the finish gets a warm glow and a faint wash beneath the line.
    const best = (up ? Math.max : Math.min)(...rc.series.map((s) => s.end.v));
    const leaders = rc.series.filter((s) => s.end.v === best);
    const leadId = leaders.length === 1 ? leaders[0].u.id : null;
    // Score badges. Teams that have finished the round dock at the right margin (nudged apart when
    // level). Teams still out on the course get their badge right beside their last hole with a short
    // stub, so nothing is drawn across holes nobody has played yet.
    const done = (s) => s.end.h >= rc.len;
    const placed = [];
    const fits = (bx, w, by) => placed.every((r) => bx + w + 4 <= r.x || r.x + r.w + 4 <= bx || Math.abs(r.y - by) >= 22);
    const docked = rc.series.filter(done).map((s) => ({ s, ly: py(s, s.end) })).sort((p, q) => p.ly - q.ly || p.s.slot - q.s.slot);
    for (let i = 1; i < docked.length; i++) if (docked[i].ly - docked[i - 1].ly < 22) docked[i].ly = docked[i - 1].ly + 22;
    const over = docked.length ? docked[docked.length - 1].ly - (m.t + ph) : 0;
    if (over > 0) docked.forEach((e) => { e.ly -= over; });
    const badge = new Map();
    docked.forEach((e) => { const w = pillW(e.s), bx = m.l + pw + 10; badge.set(e.s.u.id, { bx, by: e.ly, w }); placed.push({ x: bx, y: e.ly, w }); });
    rc.series.filter((s) => !done(s)).sort((p, q) => q.end.h - p.end.h || p.end.v - q.end.v || p.slot - q.slot).forEach((s) => {
      const w = pillW(s), ly = py(s, s.end);
      const bx = Math.min(x(s.end.h) + 12, W - w - 4);
      const tries = [0, 22, -22, 44, -44, 66, -66, 88, -88].map((d) => ly + d).filter((v) => v >= m.t - 4 && v <= m.t + ph + 4);
      const by = tries.find((v) => fits(bx, w, v)) ?? ly;
      badge.set(s.u.id, { bx, by, w });
      placed.push({ x: bx, y: by, w });
    });
    const series = [...rc.series].sort((a, b) => (a.u.id === leadId) - (b.u.id === leadId)).map((s) => {
      const pts = s.pts.map((p) => ({ x: x(p.h), y: py(s, p) }));
      const path = monotonePath(pts);
      const lead = s.u.id === leadId;
      const { bx, by, w } = badge.get(s.u.id);
      const bn = badgeName(s);
      const label = `${bn ? `${esc(bn)} ` : ""}<tspan class="rc-badge-score">${F(s.end.v)}</tspan>`;
      const changes = rc.changes.filter((c) => c.s.u.id === s.u.id).map((c) => {
        const cy = py(s, { h: c.h, v: c.v });
        return `<g class="rc-change" data-h="${c.h}"><circle cx="${x(c.h)}" cy="${cy}" r="10.5" style="fill:${s.color}" class="rc-halo"/><circle cx="${x(c.h)}" cy="${cy}" r="6.5" style="stroke:${s.color}" class="rc-ring"/><title>Hole ${c.h}: ${esc(s.u.name)} takes the lead</title></g>`;
      }).join("");
      return `<g class="rc-series${lead ? " rc-lead" : ""}" data-id="${s.u.id}">
        ${lead ? `<path class="rc-wash" fill="url(#rc-wash${k})" d="${path}L${pts[pts.length - 1].x},${m.t + ph}L${pts[0].x},${m.t + ph}Z"/>` : ""}
        <path class="rc-line" d="${path}" style="stroke:${s.color}"${lead ? ` filter="url(#rc-glow${k})"` : ""}/>
        ${changes}
        <path class="rc-connector" d="M${pts[pts.length - 1].x + 4},${pts[pts.length - 1].y}C${bx - 6},${pts[pts.length - 1].y},${bx - 10},${by},${bx},${by}" style="stroke:${s.color}"/>
        <circle class="rc-endpoint" cx="${pts[pts.length - 1].x}" cy="${pts[pts.length - 1].y}" r="3.5" style="fill:${s.color}"/>
        <rect class="rc-badge" x="${bx}" y="${by - 10}" width="${w}" height="20" rx="10" style="fill:${s.color}"/>
        <text class="rc-badge-text" x="${bx + w / 2}" y="${by + 4}" text-anchor="middle" style="fill:${teamVar(s.slot, "-on")}">${label}<title>${esc(s.u.name)} ${F(s.end.v)}</title></text>
      </g>`;
    }).join("");
    const lead = rc.series.find((s) => s.u.id === leadId);
    return `<svg class="race" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${rc.aria ? esc(rc.aria) : `Running score by hole for each ${teamFormat() ? "team" : "player"} in round ${rc.rd + 1}; ${rc.changes.length} lead change${rc.changes.length === 1 ? "" : "s"}. The table below has the same numbers.`}">
      <defs>
        <filter id="rc-glow${k}" x="-10%" y="-40%" width="120%" height="180%"><feDropShadow dx="0" dy="0" stdDeviation="2.6" flood-color="#f4c430" flood-opacity="0.55"/></filter>
        ${lead ? `<linearGradient id="rc-wash${k}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:${lead.color};stop-opacity:0.16"/><stop offset="1" style="stop-color:${lead.color};stop-opacity:0"/></linearGradient>` : ""}
      </defs>
      ${grid}
      <g class="rc-plot">${series}</g>
      <line class="rc-cross" x1="0" x2="0" y1="${m.t - 4}" y2="${m.t + ph}" visibility="hidden"/>
      <g class="rc-active"></g>
      <rect class="rc-hit" x="${m.l}" y="${m.t - 6}" width="${pw}" height="${ph + 12}" fill="transparent" data-l="${m.l}" data-w="${pw}"/>
    </svg>`;
    // (geometry for the scrubber is read back off the SVG: see renderRecap)
  }

  // ----- Race replay -----
  // Re-runs a drawn race chart from the first tee: the lines grow hole by hole, each team's pill rides
  // the front of its line with its score at that moment, and lead-change rings pop as they happen. It
  // animates the SVG raceChart already drew, so the scale and lanes never shift; stop() puts the
  // finished chart back exactly as it was.
  const reduceMotion = () => !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
  let replaySeq = 0;
  function raceReplay(svg, rc, opts = {}) {
    const NS = "http://www.w3.org/2000/svg";
    const perHole = opts.perHole || 600;
    const hit = svg.querySelector(".rc-hit"), L = +hit.dataset.l, PW = +hit.dataset.w;
    const yMin = +hit.getAttribute("y") + 2, yMax = yMin + +hit.getAttribute("height") - 4; // pills stay inside the plot
    const vb = svg.viewBox.baseVal;
    const xOf = (h) => L + (h / rc.len) * PW;
    const maxH = Math.max(...rc.series.map((s) => s.end.h));
    const clipId = `rc-reveal-${++replaySeq}`;
    const clip = document.createElementNS(NS, "clipPath"); clip.id = clipId;
    const clipRect = document.createElementNS(NS, "rect");
    clipRect.setAttribute("x", 0); clipRect.setAttribute("y", 0); clipRect.setAttribute("height", vb.height); clipRect.setAttribute("width", 0);
    clip.appendChild(clipRect);
    const SPP = 8; // curve samples per hole
    const items = rc.series.map((s) => {
      const g = svg.querySelector(`.rc-series[data-id="${s.u.id}"]`);
      const line = g.querySelector(".rc-line"), rect = g.querySelector(".rc-badge"), text = g.querySelector(".rc-badge-text");
      const dot = g.querySelector(".rc-endpoint"), score = text.querySelector(".rc-badge-score");
      // The curve's y at evenly spaced x positions, found once by walking the path.
      const total = line.getTotalLength(), ys = [];
      for (let k = 0; k <= s.end.h * SPP; k++) {
        const tx = xOf(k / SPP); let a = 0, b = total;
        for (let i = 0; i < 22; i++) { const mid = (a + b) / 2; if (line.getPointAtLength(mid).x < tx) a = mid; else b = mid; }
        ys.push(line.getPointAtLength((a + b) / 2).y);
      }
      const orig = {
        rect: ["x", "y", "width"].map((k) => rect.getAttribute(k)), text: ["x", "y"].map((k) => text.getAttribute(k)),
        dot: ["cx", "cy"].map((k) => dot.getAttribute(k)), score: score.textContent,
      };
      const pad = +orig.rect[2] - text.getComputedTextLength();
      return { s, g, line, wash: g.querySelector(".rc-wash"), conn: g.querySelector(".rc-connector"), rect, text, dot, score, ys, orig, pad,
        rings: [...g.querySelectorAll(".rc-change")].map((r) => ({ el: r, h: +r.dataset.h })) };
    });
    const yAt = (it, h) => { const f = Math.min(h, it.s.end.h) * SPP, i = Math.floor(f), t = f - i; return it.ys[i] + ((it.ys[i + 1] ?? it.ys[i]) - it.ys[i]) * t; };
    const valAt = (it, h) => ([...it.s.pts].reverse().find((p) => p.h <= h) || it.s.pts[0]).v;
    let p = maxH, active = false, running = false, raf = 0, last = 0, lastHole = -1, leader = null;

    const enter = () => {
      if (active) return;
      active = true;
      svg.querySelector("defs").appendChild(clip);
      svg.classList.add("replaying");
      items.forEach((it) => {
        it.line.setAttribute("clip-path", `url(#${clipId})`);
        if (it.wash) it.wash.setAttribute("clip-path", `url(#${clipId})`);
        it.conn.style.display = "none";
      });
    };
    const frame = () => {
      clipRect.setAttribute("width", xOf(p) + 3);
      const h = Math.floor(p + 1e-6);
      // Pills: beside each line's head, nudged apart when two would touch (as the finished chart does).
      const placed = [];
      const fits = (bx, w, by) => placed.every((r) => bx + w + 4 <= r.x || r.x + r.w + 4 <= bx || Math.abs(r.y - by) >= 22);
      const heads = items.map((it) => {
        const hp = Math.min(p, it.s.end.h), hx = xOf(hp), hy = yAt(it, hp), v = valAt(it, Math.floor(hp + 1e-6));
        return { it, hx, hy, v };
      }).sort((a, b) => a.hy - b.hy);
      heads.forEach(({ it, hx, hy, v }) => {
        it.dot.setAttribute("cx", hx); it.dot.setAttribute("cy", hy);
        const txt = (rc.fmt || fmtToPar)(v);
        if (it.score.textContent !== txt) it.score.textContent = txt;
        const w = Math.round(it.text.getComputedTextLength() + it.pad);
        const bx = Math.min(hx + 12, vb.width - w - 4);
        const by = [0, 22, -22, 44, -44, 66, -66, 88, -88].map((d) => hy + d).filter((y) => y >= yMin && y <= yMax).find((y) => fits(bx, w, y)) ?? Math.max(yMin, Math.min(yMax, hy));
        placed.push({ x: bx, y: by, w });
        it.rect.setAttribute("x", bx); it.rect.setAttribute("y", by - 10); it.rect.setAttribute("width", w);
        it.text.setAttribute("x", bx + w / 2); it.text.setAttribute("y", by + 4);
        it.rings.forEach((r) => {
          const on = h >= r.h;
          r.el.style.display = on ? "" : "none";
          if (on && r.h === h && lastHole !== h && running) { r.el.classList.remove("pop"); void r.el.getBBox(); r.el.classList.add("pop"); }
        });
      });
      // The sole leader at this moment wears a gold rim on its pill.
      const best = (rc.high ? Math.max : Math.min)(...heads.map((x) => x.v)), top = heads.filter((x) => x.v === best);
      const now = top.length === 1 ? top[0].it : null;
      if (now !== leader) { items.forEach((it) => it.g.classList.toggle("rc-now-lead", it === now)); leader = now; }
      if (h !== lastHole) { lastHole = h; opts.onTick && opts.onTick(h, p); }
    };
    const loop = (t) => {
      if (!running) return;
      if (!svg.isConnected) { running = false; return; }
      p = Math.min(maxH, p + Math.max(0, t - last) / perHole); last = Math.max(last, t);
      frame();
      if (p >= maxH) { running = false; setTimeout(() => { if (!running && p >= maxH) finish(); }, 900); return; }
      raf = requestAnimationFrame(loop);
    };
    const restore = () => {
      if (!active) return;
      active = false; running = false; cancelAnimationFrame(raf);
      clip.remove(); svg.classList.remove("replaying");
      items.forEach((it) => {
        it.line.removeAttribute("clip-path"); if (it.wash) it.wash.removeAttribute("clip-path");
        it.conn.style.display = "";
        ["x", "y", "width"].forEach((k, i) => it.rect.setAttribute(k, it.orig.rect[i]));
        ["x", "y"].forEach((k, i) => it.text.setAttribute(k, it.orig.text[i]));
        ["cx", "cy"].forEach((k, i) => it.dot.setAttribute(k, it.orig.dot[i]));
        it.score.textContent = it.orig.score;
        it.g.classList.remove("rc-now-lead");
        it.rings.forEach((r) => { r.el.style.display = ""; r.el.classList.remove("pop"); });
      });
      leader = null; lastHole = -1; p = maxH;
    };
    const finish = () => { restore(); opts.onDone && opts.onDone(); };
    const ctl = {
      maxH,
      get running() { return running; },
      get active() { return active; },
      get pos() { return p; },
      play() {
        if (reduceMotion()) return;
        if (!active || p >= maxH) { p = 0; lastHole = -1; }
        enter(); frame();
        running = true; last = performance.now(); raf = requestAnimationFrame(loop);
        opts.onState && opts.onState();
      },
      pause() { running = false; cancelAnimationFrame(raf); opts.onState && opts.onState(); },
      seek(to) {
        running = false; cancelAnimationFrame(raf);
        p = Math.max(0, Math.min(maxH, to));
        if (p >= maxH) { finish(); return; }
        enter(); frame(); opts.onState && opts.onState();
      },
      stop() { restore(); },
    };
    return ctl;
  }

  // The skins race: each side's running skins total after every settled hole of round rd, starting
  // from what it carried in from earlier rounds. Same shape as computeRecap's series, so raceChart
  // and raceReplay draw it; rc.high flips the scale so more skins sit higher.
  function skinsRace(rd) {
    const t = S.state.tournament;
    if (!t.skins) return null;
    const sk = computeSkins(S.state);
    if (sk.field.length < 2) return null;
    const len = roundLen();
    const tot = new Map(sk.field.map((p) => [p.id, 0]));
    const add = (id, x) => tot.set(id, Math.round((tot.get(id) + x) * 1e9) / 1e9);
    const score = (h) => {
      if (h.status === "won") add(h.leaders[0].id, h.value);
      if (h.status === "split") h.leaders.forEach((p) => add(p.id, h.each));
    };
    sk.holes.slice(0, rd * len).forEach(score);
    const pts = new Map(sk.field.map((p) => [p.id, [{ h: 0, v: tot.get(p.id) }]]));
    let settled = 0;
    for (const h of sk.holes.slice(rd * len, (rd + 1) * len)) {
      if (!["won", "carry", "split"].includes(h.status)) break;
      score(h); settled++;
      sk.field.forEach((p) => pts.get(p.id).push({ h: settled, v: tot.get(p.id) }));
    }
    if (!settled) return null;
    const series = sk.field.map((u) => {
      const slot = teamSlot(S.state, u.id), ps = pts.get(u.id);
      return { u, pts: ps, slot, color: teamVar(slot), dark: teamVar(slot, "-dk"), end: ps[ps.length - 1] };
    });
    const changes = []; let lastLeader = null;
    for (let h = 0; h <= settled; h++) {
      const at = series.map((x) => ({ x, v: x.pts[h].v })), best = Math.max(...at.map((a) => a.v));
      const top = at.filter((a) => a.v === best);
      if (best <= 0 || top.length !== 1) continue;
      const id = top[0].x.u.id;
      if (lastLeader && id !== lastLeader && h > 0) changes.push({ h, s: top[0].x, v: best });
      lastLeader = id;
    }
    const unit = teamFormat() ? "team" : "player";
    return {
      rd, len, series, changes, high: true, fmt: fmtSkins, key: "sk",
      aria: `Running skins total by hole for each ${unit} in round ${rd + 1}; ${changes.length} change${changes.length === 1 ? "" : "s"} at the top. The tally above has the same numbers.`,
    };
  }

  // A race chart's spotlight pills, plot area and replay bar (wired up by mountRace).
  function raceBlock(rc, unit) {
    const F = rc.fmt || fmtToPar, dir = rc.high ? -1 : 1;
    return `<div class="rc-legend" role="group" aria-label="Spotlight a ${unit}">${[...rc.series].sort((a, b) => dir * (a.end.v - b.end.v) || a.slot - b.slot).map((s) => `<button type="button" class="rc-pill${S.recapFocus === s.u.id ? " on" : ""}" data-focus="${s.u.id}" aria-pressed="${S.recapFocus === s.u.id}"><i style="background:${s.color}"></i><span>${esc(s.u.name)}</span><b>${F(s.end.v)}</b></button>`).join("")}</div>
          <div class="rc-wrap"><div class="rc-tip" hidden></div></div>
          <div class="rc-replay">
            <button type="button" class="rc-play"${reduceMotion() ? " hidden" : ""}><svg viewBox="0 0 16 16" aria-hidden="true"><path class="i-play" d="M4.5 2.8v10.4a.6.6 0 0 0 .9.5l8.2-5.2a.6.6 0 0 0 0-1L5.4 2.3a.6.6 0 0 0-.9.5z"/><path class="i-pause" d="M4 2.5h2.8v11H4zM9.2 2.5H12v11H9.2z"/></svg><span>Replay</span></button>
            <input type="range" class="rc-scrub" min="0" step="0.01" aria-label="Scrub through the round, hole by hole">
            <span class="rc-hole" aria-live="off"></span>
          </div>`;
  }

  // Recap skins: who won what in this round, as a rack of coins (one per hole won, stamped with the
  // hole; a carryover win is a wider coin marked with its value), plus the round's key skins facts.
  function recapSkins(rd, race) {
    const t = S.state.tournament;
    if (!t.skins) return "";
    const sk = computeSkins(S.state);
    if (sk.field.length < 2) return "";
    const len = roundLen(), multi = roundCount() > 1;
    const holes = sk.holes.slice(rd * len, (rd + 1) * len);
    const settled = holes.filter((h) => ["won", "carry", "split"].includes(h.status));
    if (!settled.length) return "";
    const rows = new Map(sk.field.map((p) => [p.id, { p, total: 0, coins: [] }]));
    holes.forEach((h) => {
      if (h.status === "won") { const r = rows.get(h.leaders[0].id); r.total += h.value; r.coins.push({ h, v: h.value }); }
      if (h.status === "split") h.leaders.forEach((p) => { const r = rows.get(p.id); r.total = Math.round((r.total + h.each) * 1e9) / 1e9; r.coins.push({ h, v: h.each, split: true }); });
    });
    const weekend = new Map(sk.standings.map((r) => [r.p.id, r.skins]));
    const list = [...rows.values()].sort((a, b) => b.total - a.total || (weekend.get(b.p.id) - weekend.get(a.p.id)) || a.p.name.localeCompare(b.p.name));
    const top = list[0].total;
    const coin = (c) => `<span class="rs-coin${c.v > 1 ? " big" : ""}${c.split ? " split" : ""}" title="Hole ${holeLabel(c.h.i)}${c.v !== 1 ? `, ${fmtSkins(c.v)} skins` : ""}"><b>${holeNo(c.h.i)}</b>${c.v > 1 ? `<i>×${c.v}</i>` : c.split && c.v < 1 ? `<i>${fmtSkins(c.v)}</i>` : ""}</span>`;
    const won = holes.filter((h) => h.status === "won");
    const biggest = won.length ? won.reduce((m, h) => (h.value > m.value ? h : m)) : null;
    const carried = holes.filter((h) => h.status === "carry").length;
    const last = holes[holes.length - 1];
    const potOut = sk.carryMode && last.status === "carry" ? last.value : 0;
    const unit = teamFormat() ? "team" : "player";
    return `
        <div class="board-card recap-skins">
          <div class="board-bar"><div><h2 class="board-title">Skins</h2><p class="board-meta">${multi ? `Round ${rd + 1} · ` : ""}${TIE_LABELS[sk.ties]}${sk.net ? " · Net scores" : ""} · ${settled.length} of ${len} holes settled</p></div></div>
          <ol class="rs-tally">${list.map((r, i) => `
            <li class="${r.total ? "" : "rs-none"}${r.total && r.total === top ? " rs-top" : ""}">
              <span class="rs-pos">${r.total ? `${list.filter((o) => o.total === r.total).length > 1 ? "T" : ""}${list.findIndex((o) => o.total === r.total) + 1}` : "–"}</span>
              <span class="rs-who">${crest(r.p.id)}<span class="pname">${esc(r.p.name)}</span></span>
              <span class="rs-coins">${r.coins.length ? r.coins.map(coin).join("") : `<span class="rs-empty">No skins${multi ? " this round" : ""}</span>`}</span>
              <span class="rs-total"><b>${fmtSkins(r.total)}</b>${multi ? `<small>${fmtSkins(weekend.get(r.p.id) || 0)} total</small>` : ""}</span>
            </li>`).join("")}
          </ol>
          ${race ? `<section class="rs-race" data-race="skins">
            <header class="sk-matrix-head"><h3>Skins race</h3><span class="rs-race-note">Running total after each hole${multi && rd ? ", carrying earlier rounds" : ""}</span></header>
            ${raceBlock(race, unit)}
          </section>` : ""}
          <div class="sk-pot rs-facts">
            <div><span class="sk-pot-label">Biggest skin</span><b>${biggest ? `${crest(biggest.leaders[0].id, "xs")} No. ${holeNo(biggest.i)}${biggest.value > 1 ? ` <small>×${biggest.value}</small>` : ""}` : "–"}</b></div>
            <div><span class="sk-pot-label">${sk.carryMode ? "Ties carried" : "Tied holes"}</span><b>${sk.carryMode ? carried : holes.filter((h) => h.status === "split").length} <small>hole${(sk.carryMode ? carried : holes.filter((h) => h.status === "split").length) === 1 ? "" : "s"}</small></b></div>
            <div><span class="sk-pot-label">${multi && rd < roundCount() - 1 ? `Into Round ${rd + 2}` : sk.carryMode ? "Left in the pot" : "Skins won"}</span><b class="${potOut ? "hot" : ""}">${sk.carryMode ? (potOut ? `${potOut} skin${potOut > 1 ? "s" : ""}` : "Nothing") : fmtSkins(list.reduce((a, r) => a + r.total, 0))}</b></div>
          </div>
          <section class="sk-matrix rs-matrix" aria-label="Skins by hole, round ${rd + 1}">
            <header class="sk-matrix-head"><h3>Hole by hole</h3><span class="sk-key"><i class="k-won"></i>Won <i class="k-carry"></i>Carry <i class="k-live"></i>Live</span></header>
            ${skinsMatrix(sk, rd)}
          </section>
        </div>`;
  }

  function renderRecap() {
    const el = $("#view-recap");
    (S.rcReplays || []).forEach((r) => r.stop()); S.rcReplays = [];
    S.replayPending = false;
    const avail = recapRounds(S.state);
    if (!avail.length) { location.hash = "#/board"; return; }
    if (S.recapRound == null || !avail.includes(S.recapRound)) S.recapRound = avail[avail.length - 1];
    const rc = computeRecap(S.state, S.recapRound);
    const skRace = skinsRace(rc.rd);
    const multi = roundCount() > 1;
    const unit = teamFormat() ? "team" : "player";
    const title = multi ? `Round ${rc.rd + 1} recap` : "Round recap";
    const [first, second] = rc.standings;
    const tiedTop = rc.standings.filter((c) => c.after === first.after);
    const headline = tiedTop.length > 1
      ? `${tiedTop.map((c) => esc(c.u.name)).join(" and ")} share the lead at ${fmtToPar(first.after)}`
      : `${esc(first.u.name)} ${multi && rc.rd < roundCount() - 1 ? "leads" : "is on top"} at ${fmtToPar(first.after)}${second ? `, ${second.after - first.after} ahead of ${esc(second.u.name)}` : ""}`;
    // Holes by how they played: medallion, a bar scaled to the widest swing either way, the average.
    const maxAvg = Math.max(0.01, ...[...rc.toughest, ...rc.easiest].map((hh) => Math.abs(hh.avg)));
    const holeRow = (hh) => `<li>
      <span class="rc-med"><b>${hh.j + 1}</b><small>Par ${hh.par}</small></span>
      <span class="rc-bar ${hh.avg > 0 ? "over" : "under"}" aria-hidden="true"><i style="width:${Math.max(6, Math.round((Math.abs(hh.avg) / maxAvg) * 100))}%"></i></span>
      <span class="rc-val ${hh.avg > 0 ? "over" : "under"}">${fmtAvg(hh.avg)}<small>avg</small></span>
    </li>`;
    el.innerHTML = `
      <div class="recap">
        ${avail.length > 1 ? `<div class="chips" role="tablist" aria-label="Round">${avail.map((k) => `<button type="button" role="tab" class="chip" data-recap="${k}" aria-selected="${k === rc.rd}">Round ${k + 1}</button>`).join("")}</div>` : ""}
        <div class="recap-hero">
          <p class="eyebrow">${title}</p>
          <h2>${headline}</h2>
          <p>${rc.low ? `Low round: <b>${esc(rc.low.u.name)}</b> ${rc.low.gross} (${fmtToPar(rc.low.toPar)}).` : ""} ${rc.finished < rc.total ? `${rc.finished} of ${rc.total} ${unit}s have finished this round.` : ""}</p>
        </div>
        <div class="ribbon ribbon-4">
          <div class="rb"><span class="rb-label">Birdies</span><span class="rb-num tp-under">${rc.field.birdies}</span><span class="rb-foot">field total</span></div>
          <div class="rb"><span class="rb-label"><span class="lg-only">Eagles or better</span><span class="sm-only">Eagles+</span></span><span class="rb-num">${rc.field.eagles}</span><span class="rb-foot">${rc.shots.length ? "see below" : "none"}</span></div>
          <div class="rb"><span class="rb-label"><span class="lg-only">Bogeys or worse</span><span class="sm-only">Bogeys+</span></span><span class="rb-num">${rc.field.bogeys}</span><span class="rb-foot">field total</span></div>
          <div class="rb"><span class="rb-label"><span class="lg-only">Lead changes</span><span class="sm-only">Lead chg</span></span><span class="rb-num">${rc.changes.length}</span><span class="rb-foot">${rc.changes.length ? `last: hole ${rc.changes[rc.changes.length - 1].h}` : "wire to wire"}</span></div>
        </div>
        ${recapSkins(rc.rd, skRace)}
        <div class="board-card recap-chart-card" data-race="strokes">
          <div class="board-bar"><div><h2 class="board-title">The Race</h2><p class="board-meta">Running score after each hole${multi && rc.rd ? ", carrying earlier rounds" : ""}. Rings mark lead changes. Tap the chart for the standings at any hole, or replay it from the first tee.</p></div></div>
          ${raceBlock(rc, unit)}
          <table class="lb sk-table rc-table">
            <thead><tr><th class="c-pos" scope="col">Pos</th><th class="c-player" scope="col">${unit === "team" ? "Team" : "Player"}</th><th scope="col">Round</th><th scope="col">Birdies+</th><th scope="col">Pars</th><th scope="col">Bogeys+</th><th class="c-tot" scope="col">${multi ? "Overall" : "To Par"}</th></tr></thead>
            <tbody>${rc.standings.map((c, i) => `<tr>
              <td class="c-pos">${rc.standings.findIndex((o) => o.after === c.after) + 1}</td>
              <td class="c-player"><div class="unit">${crest(c.u.id)}<span class="pname">${esc(c.u.name)}</span></div></td>
              <td>${c.gross} <span class="${toParClass(c.toPar)}">(${fmtToPar(c.toPar)})</span>${c.played < rc.len ? ` <span class="muted-inline">thru ${c.played}</span>` : ""}</td>
              <td>${c.birdies + c.eagles}</td><td>${c.pars}</td><td>${c.bogeys + c.worse}</td>
              <td class="c-tot"><span class="${toParClass(c.after)}">${fmtToPar(c.after)}</span></td></tr>`).join("")}</tbody>
          </table>
        </div>
        <div class="recap-holes">
          <section class="rc-card"><h3 class="rc-card-title">Toughest holes</h3><ol class="rc-stat">${rc.toughest.map(holeRow).join("") || `<li class="rc-none">No hole played over par.</li>`}</ol></section>
          <section class="rc-card"><h3 class="rc-card-title">Easiest holes</h3><ol class="rc-stat">${rc.easiest.map(holeRow).join("") || `<li class="rc-none">No hole played under par.</li>`}</ol></section>
        </div>
        ${rc.shots.length ? `<section class="rc-card rc-shots"><h3 class="rc-card-title">Shots of the round</h3><ol class="rc-stat">${rc.shots.map((sh) => `<li>
          <span class="rc-med"><b>${sh.j + 1}</b><small>Par ${sh.par}</small></span>
          <span class="rc-shot-text">${crest(sh.u.id, "sm")}<b>${esc(sh.u.name)}</b> made ${resultName(sh.x, sh.par).toLowerCase()}</span>
          <span class="feed-mark"><span class="sc ${scoreClass(sh.x, sh.par)}">${sh.x}</span></span>
        </li>`).join("")}</ol></section>` : ""}
      </div>`;
    el.querySelectorAll("[data-recap]").forEach((b) => b.addEventListener("click", () => { S.recapRound = +b.dataset.recap; renderRecap(); }));
    el.querySelectorAll("[data-race]").forEach((card) => S.rcReplays.push(mountRace(card, card.dataset.race === "skins" ? skRace : rc)));
  }

  // Draws a race into its card and wires the spotlight pills, the scrubber tooltip and the replay bar.
  function mountRace(el, rc) {
    const F = rc.fmt || fmtToPar, dir = rc.high ? -1 : 1;
    const wrap = $(".rc-wrap", el);
    wrap.insertAdjacentHTML("afterbegin", raceChart(rc, wrap.clientWidth - 16));
    const svg = wrap.querySelector("svg"), hit = svg.querySelector(".rc-hit"), cross = svg.querySelector(".rc-cross");
    const active = svg.querySelector(".rc-active"), tip = $(".rc-tip", el);
    // Spotlight: a tapped pill keeps one team at full strength and dims the rest; hovering previews it.
    const spotlight = (id) => {
      svg.classList.toggle("has-focus", !!id);
      svg.querySelectorAll(".rc-series").forEach((g) => g.classList.toggle("focused", g.dataset.id === id));
    };
    spotlight(S.recapFocus);
    el.querySelectorAll("[data-focus]").forEach((b) => {
      b.addEventListener("click", () => { S.recapFocus = S.recapFocus === b.dataset.focus ? null : b.dataset.focus; renderRecap(); });
      b.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") spotlight(b.dataset.focus); });
      b.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") spotlight(S.recapFocus); });
    });
    // Scrubber: snaps to the nearest hole, puts a dot on every line there, and keeps the tooltip beside
    // (never over) the crosshair: right of it early in the round, left of it from two-thirds on.
    const lineY = (s, h) => ({ p: [...s.pts].reverse().find((q) => q.h <= h) });
    const show = (evt) => {
      const box = svg.getBoundingClientRect(), sx = svg.viewBox.baseVal.width / box.width;
      const l = +hit.dataset.l, w = +hit.dataset.w;
      const h = Math.max(0, Math.min(rc.len, Math.round((((evt.clientX - box.left) * sx) - l) / w * rc.len)));
      const cx = l + (h / rc.len) * w;
      cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
      const at = rc.series.map((s) => ({ s, p: lineY(s, h).p })).filter((q) => q.p).sort((a, b) => dir * (a.p.v - b.p.v) || a.s.slot - b.s.slot);
      active.innerHTML = at.filter((q) => q.p.h === h).map((q) => {
        const line = svg.querySelector(`.rc-series[data-id="${q.s.u.id}"] .rc-line`);
        // find the curve's y at this x by walking the path (exact even with tie lanes)
        let a = 0, b = line.getTotalLength();
        for (let k = 0; k < 24; k++) { const mid = (a + b) / 2; if (line.getPointAtLength(mid).x < cx) a = mid; else b = mid; }
        const pt = line.getPointAtLength((a + b) / 2);
        return `<circle class="rc-dot" cx="${cx}" cy="${pt.y}" r="5" style="fill:${q.s.color}"/>`;
      }).join("");
      tip.innerHTML = `<b>${h ? `After hole ${h}` : rc.rd ? `Start of round ${rc.rd + 1}` : "Start of round"}</b>${at.map((q) => `<span><i style="background:${q.s.dark}"></i>${esc(q.s.u.name)}<em>${F(q.p.v)}${q.p.h < h ? `<small> thru ${q.p.h}</small>` : ""}</em></span>`).join("")}`;
      tip.hidden = false;
      const px = cx / sx + (box.left - wrap.getBoundingClientRect().left), gap = 16; // crosshair x within the wrapper
      const left = h > rc.len * (2 / 3) ? px - gap - tip.offsetWidth : px + gap;
      tip.style.left = `${Math.max(4, Math.min(left, wrap.clientWidth - tip.offsetWidth - 4))}px`;
    };
    const hide = () => { cross.setAttribute("visibility", "hidden"); active.innerHTML = ""; tip.hidden = true; };
    hit.addEventListener("pointermove", show);
    hit.addEventListener("pointerdown", show);
    hit.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") hide(); });
    // Replay: the button plays, pauses and resumes; the slider scrubs to any point in the round.
    const btn = $(".rc-play", el), scrub = $(".rc-scrub", el), holeLbl = $(".rc-hole", el);
    const idleLabel = (n) => (n >= rc.len ? "Final" : `Thru ${n}`);
    const rp = raceReplay(svg, rc, {
      perHole: Math.max(380, Math.min(650, 11000 / rc.len)),
      onTick: (h) => { holeLbl.textContent = h ? `Hole ${h}` : "First tee"; },
      onState: () => sync(),
      onDone: () => { sync(); if (S.replayPending && S.view === "recap" && !S.rcReplays.some((r) => r.active)) renderRecap(); },
    });
    scrub.max = rp.maxH;
    const sync = () => {
      btn.classList.toggle("is-playing", rp.running);
      btn.querySelector("span").textContent = rp.running ? "Pause" : rp.active ? "Play" : "Replay";
      btn.setAttribute("aria-label", rp.running ? "Pause the replay" : rp.active ? "Resume the replay" : "Replay the race from the first tee");
      if (!rp.active) { scrub.value = rp.maxH; holeLbl.textContent = idleLabel(rp.maxH); }
    };
    let rafScrub = 0;
    const follow = () => { if (rp.running) { scrub.value = rp.pos; rafScrub = requestAnimationFrame(follow); } };
    btn.addEventListener("click", () => {
      if (rp.running) rp.pause();
      else {
        (S.rcReplays || []).forEach((r) => { if (r !== rp && r.active) r.seek(r.maxH); }); // one race at a time
        rp.play(); cancelAnimationFrame(rafScrub); rafScrub = requestAnimationFrame(follow);
      }
    });
    scrub.addEventListener("input", () => { rp.seek(+scrub.value); const h = Math.floor(+scrub.value + 1e-6); if (rp.active) holeLbl.textContent = h ? `Hole ${h}` : "First tee"; });
    sync();
    return rp;
  }

  // ----- My Round -----
  function activePlayer() {
    const id = S.devicePlayers.some((d) => d.id === S.active) ? S.active : S.devicePlayers[0]?.id;
    if (id !== S.active) setActive(id ?? null);
    return S.state.players.find((p) => p.id === id) || null;
  }

  function firstOpenHole(p) {
    let last = -1;
    p.scores.forEach((s, i) => { if (s != null) last = i; });
    const next = (last + 1) % holeCount();
    if (p.scores[next] == null) return next;
    const any = p.scores.findIndex((s) => s == null);
    return any === -1 ? holeCount() - 1 : any;
  }

  function renderPlay() {
    const el = $("#view-play");
    const p = activePlayer();
    if (!p) { location.hash = "#/join"; return; }
    const t = S.state.tournament;
    const team = teamOf(p);
    if ((teamFormat() && !team) || S.play.pickTeam) { renderTeamPicker(el, p, team); return; }
    // In a scramble this phone scores the team's card; otherwise the player's own.
    const scramble = fmt() === "scramble";
    const card = scramble ? teamUnits(S.state).find((u) => u.id === team.id) : p;

    if (S.play.forPlayer !== card.id || S.play.hole == null) {
      S.play = { hole: firstOpenHole(card), draft: null, draftPutts: undefined, forPlayer: card.id };
    }
    const h = S.play.hole;
    const par = t.pars[h];
    const saved = card.scores[h];
    const value = S.play.draft ?? saved ?? par;
    const savedPutts = card.putts[h];
    const putts = S.play.draftPutts !== undefined ? S.play.draftPutts : savedPutts;
    const dirty = (S.play.draft != null && S.play.draft !== saved) || (puttsOn() && S.play.draftPutts !== undefined && S.play.draftPutts !== savedPutts) || saved == null;

    const board = computeBoard(S.state, effectiveMode(), scramble ? teamUnits(S.state) : S.state.players);
    const me = board.find((r) => r.p.id === card.id);
    const teamRow = fmt() === "bestball" && team ? computeBoard(S.state, effectiveMode()).find((r) => r.p.id === team.id) : null;
    const strokes = strokesAt(hcp(card), t, h);
    const locked = t.locked;

    // In a scramble, players on the same team share one card, so they share one chip.
    const onPhone = S.devicePlayers.map((d) => S.state.players.find((x) => x.id === d.id)).filter(Boolean);
    const chipFor = scramble
      ? onPhone.filter((pl, i) => !pl.teamId || onPhone.findIndex((o) => o.teamId === pl.teamId) === i)
      : onPhone;
    const chips = chipFor.length > 1 || S.devicePlayers.length > 1 ? `
      <div class="chips" role="tablist" aria-label="Players on this device">
        ${chipFor.map((pl) => {
          const selected = scramble && pl.teamId ? pl.teamId === p.teamId : pl.id === p.id;
          return `<button type="button" role="tab" class="chip" data-player="${pl.id}" aria-selected="${selected}">${esc(scramble && teamOf(pl) ? teamOf(pl).name : pl.name)}</button>`;
        }).join("")}
        ${S.devicePlayers.length < MAX_PER_PHONE ? `<a class="chip chip-add" href="#/join">+ Add</a>` : ""}
      </div>` : "";

    // One tap per score: eagle through triple, plus "More" for anything higher (each tap adds a stroke).
    const quick = [];
    for (let d = -2; d <= 3; d++) {
      const s = par + d;
      if (s < 1) continue;
      quick.push(`<button type="button" class="quick ${scoreClass(s, par).replace("sc-", "r-")}${s === value ? " on" : ""}" data-score="${s}" ${locked ? "disabled" : ""}><b>${s}</b><small>${shortName(s, par)}</small></button>`);
    }
    const high = value > par + 3;
    quick.push(`<button type="button" class="quick r-double${high ? " on" : ""}" data-more ${locked || value >= 20 ? "disabled" : ""} aria-label="${high ? `${value}, tap to add a stroke` : "Higher score"}"><b>${high ? value : `${par + 4}+`}</b><small>${high ? "Tap +1" : "More"}</small></button>`);
    const suggest = saved == null && S.play.draft == null;
    const heroKey = `${card.id}:${h}`;
    const pop = S.play.heroKey === heroKey && S.play.heroVal !== value;
    S.play.heroKey = heroKey; S.play.heroVal = value;

    el.innerHTML = `
      <div class="play">
        ${chips}
        <div class="play-head">
          <div>
            <p class="eyebrow">${scramble ? "Scoring for team" : S.devicePlayers.length > 1 ? "Scoring for" : "Playing as"}</p>
            <h2 class="play-name">${esc(card.name)}${hcp(card) != null ? ` <span class="hcp">HCP ${card.handicap}</span>` : ""}</h2>
            ${scramble ? `<p class="team-members">${card.members.map((m) => esc(m.name)).join(", ")}</p>` : team ? `<p class="team-members">Team ${esc(team.name)}</p>` : ""}
          </div>
          <div class="play-links">
            ${S.devicePlayers.length === 1 ? `<a class="link-small" href="#/join"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>${scramble ? "Add a player" : "Score for your group"}</a>` : ""}
            ${S.state.teams.length ? `<button type="button" class="link-small" data-change-team>${team ? `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13"/></svg>Change team` : `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>Join a team`}</button>` : ""}
          </div>
        </div>

        <div class="stat-row">
          <div class="stat"><span class="stat-label">Position</span><span class="stat-val">${me.thru ? esc(me.pos) : "–"}</span></div>
          <div class="stat"><span class="stat-label">To par${effectiveMode() === "net" ? " (net)" : ""}</span><span class="stat-val ${toParClass(me.toPar, me.thru > 0)}">${fmtToPar(me.toPar, me.thru > 0)}</span></div>
          <div class="stat"><span class="stat-label">Thru</span><span class="stat-val">${thruLabel(me)}</span></div>
        </div>
        ${teamRow ? `<p class="team-line">Team ${esc(team.name)} best ball: <b class="${toParClass(teamRow.toPar, teamRow.thru > 0)}">${fmtToPar(teamRow.toPar, teamRow.thru > 0)}</b>${teamRow.thru ? ` · ${esc(teamRow.pos)} · thru ${thruLabel(teamRow)}` : " · not started"}</p>` : ""}

        ${roundCount() > 1 ? `
        <div class="chips round-chips" role="tablist" aria-label="Rounds">
          ${Array.from({ length: roundCount() }, (_, k) => `<button type="button" role="tab" class="chip" data-play-round="${k}" aria-selected="${k === roundOf(h)}">Round ${k + 1}${me.rounds[k].done ? " ✓" : ""}</button>`).join("")}
        </div>` : ""}
        <div class="hole-strip" role="tablist" aria-label="Holes" style="--holes: ${roundLen()}">
          ${t.pars.map((hp, i) => roundOf(i) !== roundOf(h) ? "" : `<button type="button" role="tab" class="hs ${scoreClass(card.scores[i], hp).replace("sc-", "r-")}${i === h ? " current" : ""}${card.scores[i] != null ? " done" : ""}" data-hole="${i}" aria-selected="${i === h}" aria-label="Hole ${holeLabel(i)}${card.scores[i] != null ? `, scored ${card.scores[i]}` : ""}">${holeNo(i)}</button>`).join("")}
        </div>

        <div class="hole-card${locked ? " is-locked" : ""}">
          <div class="hole-top">
            <div class="hole-no"><span>${roundCount() > 1 ? `R${roundOf(h) + 1} · Hole` : "Hole"}</span><b>${holeNo(h)}</b></div>
            <div class="hole-info">
              <span class="hole-par">Par ${par}</span>
              <span class="hole-si">Stroke index ${holeIndex(t)[h]}${strokes > 0 ? ` · <b class="gets">you get ${strokes} stroke${strokes > 1 ? "s" : ""}</b>` : ""}</span>
            </div>
          </div>

          <div class="hero-score${suggest ? " is-suggest" : ""}${pop ? " pop" : ""}" aria-live="polite">
            <span class="sc ${scoreClass(value, par)} hero-mark">${value}</span>
            <span class="hero-name">${resultName(value, par)}${suggest ? "<small>Tap your score</small>" : saved != null && S.play.draft == null ? "<small>Saved</small>" : ""}</span>
          </div>

          <div class="quicks" role="group" aria-label="Score">${quick.join("")}</div>

          ${puttsOn() ? `<div class="putts">
            <span class="putts-label">Putts <small>optional</small></span>
            <div class="putt-opts">
              ${[0, 1, 2, 3, 4].map((n) => `<button type="button" class="putt${putts === n ? " on" : ""}" data-putts="${n}" ${locked ? "disabled" : ""}>${n === 4 ? "4+" : n}</button>`).join("")}
            </div>
          </div>` : ""}

          ${locked ? `<p class="locked-note">Scoring is closed. The host has locked the leaderboard.</p>` : ""}

          <div class="play-actions">
            <button type="button" class="btn btn-ghost" data-nav="-1" ${h === 0 ? "disabled" : ""}>← Prev</button>
            <button type="button" class="btn btn-gold btn-save" data-save ${locked ? "disabled" : ""}>
              ${dirty ? (h === holeCount() - 1 ? "Save & Finish" : "Save & Next") : h === holeCount() - 1 ? "Saved" : "Next →"}
            </button>
          </div>
          ${saved != null && !locked ? `<button type="button" class="link-small clear-hole" data-clear>Clear this hole</button>` : ""}
        </div>

        ${roundCount() > 1 && me.cur < roundCount() - 1 && me.rounds[me.cur].done && !me.rounds[me.cur + 1].played
          ? `<div class="done-banner"><b>Round ${me.cur + 1} complete.</b> ${scramble ? "Your team" : "You"} shot <span class="${toParClass(me.rounds[me.cur].toPar)}">${fmtToPar(me.rounds[me.cur].toPar)}</span> today and ${fmtToPar(me.toPar)} overall. See you for Round ${me.cur + 2}.</div>` : ""}
        ${me.thru === holeCount() ? `<div class="done-banner"><b>Round complete.</b> ${scramble ? "Your team" : "You"} finished at <span class="${toParClass(me.toPar)}">${fmtToPar(me.toPar)}</span>. Head to the clubhouse.</div>` : ""}

        <div class="play-card">
          <h3 class="section-title">${scramble ? "Team scorecard" : "Your scorecard"}</h3>
          ${scorecard(card, t, me)}
        </div>
      </div>`;

    centerHoleStrip();
    el.querySelectorAll("[data-player]").forEach((b) => b.addEventListener("click", () => { setActive(b.dataset.player); renderPlay(); }));
    el.querySelector("[data-change-team]")?.addEventListener("click", () => { S.play.pickTeam = true; renderPlay(); });
    el.querySelectorAll("[data-play-round]").forEach((b) => b.addEventListener("click", () => {
      const a = +b.dataset.playRound * roundLen();
      const open = card.scores.slice(a, a + roundLen()).findIndex((x) => x == null);
      gotoHole(a + (open < 0 ? 0 : open));
    }));
    el.querySelectorAll("[data-hole]").forEach((b) => b.addEventListener("click", () => gotoHole(+b.dataset.hole)));
    el.querySelector("[data-more]")?.addEventListener("click", () => {
      S.play.draft = Math.min(20, high ? value + 1 : par + 4);
      renderPlay();
    });
    el.querySelectorAll("[data-score]").forEach((b) => b.addEventListener("click", () => {
      if (locked) return;
      S.play.draft = +b.dataset.score;
      renderPlay();
    }));
    el.querySelectorAll("[data-putts]").forEach((b) => b.addEventListener("click", () => {
      const n = +b.dataset.putts;
      S.play.draftPutts = putts === n ? null : n;
      renderPlay();
    }));
    el.querySelector("[data-nav]")?.addEventListener("click", () => gotoHole(h - 1));
    el.querySelector("[data-save]")?.addEventListener("click", async (e) => {
      if (!dirty) { if (h < holeCount() - 1) gotoHole(h + 1); return; }
      await saveHole(p, card, h, value, putts, e.currentTarget);
    });
    el.querySelector("[data-clear]")?.addEventListener("click", async (e) => {
      await saveHole(p, card, h, null, null, e.currentTarget);
    });
  }

  function renderTeamPicker(el, p, team) {
    const teams = S.state.teams;
    const why = fmt() === "scramble"
      ? "In a scramble your team posts one score per hole. Anyone on the team can enter it."
      : fmt() === "bestball"
        ? "Everyone plays their own ball. Your team's score on each hole is its lowest score."
        : "Teams are optional in this format. Your scores also count toward your team's total.";
    el.innerHTML = `
      <div class="play">
        <div class="join-hero">
          <p class="eyebrow">${esc(p.name)}</p>
          <h2>${team ? "Change team" : "Pick your team"}</h2>
          <p>${why}</p>
        </div>
        ${teams.length ? `<div class="team-pick">${teams.map((tm) => {
          const members = S.state.players.filter((x) => x.teamId === tm.id);
          return `<button type="button" class="team-opt${tm.id === p.teamId ? " on" : ""}" data-team="${tm.id}"><b>${teamFormat() ? teamDot(tm.id) : ""}${esc(tm.name)}</b><small>${members.map((m) => esc(m.name)).join(", ") || "No players yet"}</small></button>`;
        }).join("")}</div>` : `<p class="locked-note">The host hasn't set up teams yet. This page updates as soon as they do.</p>`}
        ${team || !teamFormat() ? `<button type="button" class="link-small" data-cancel>${team ? `Stay on ${esc(team.name)}` : "Skip for now"}</button>` : ""}
      </div>`;
    el.querySelectorAll("[data-team]").forEach((b) => b.addEventListener("click", async () => {
      const cred = S.devicePlayers.find((d) => d.id === p.id);
      try {
        await api("/api/team", { playerId: p.id, token: cred.token, teamId: b.dataset.team });
        const pl = S.state.players.find((x) => x.id === p.id);
        if (pl) pl.teamId = b.dataset.team;
        S.play = { hole: null, draft: null, draftPutts: undefined, forPlayer: null };
        toast(`You're on ${S.state.teams.find((x) => x.id === b.dataset.team)?.name}.`, "good");
        renderPlay();
      } catch (ex) { toast(ex.message, "bad"); }
    }));
    el.querySelector("[data-cancel]")?.addEventListener("click", () => { S.play.pickTeam = false; renderPlay(); });
  }

  // Scroll the strip itself (not the page) so the current hole is visible.
  function centerHoleStrip() {
    const strip = $(".hole-strip");
    const cur = strip?.querySelector(".current");
    if (!cur) return;
    strip.scrollLeft = cur.offsetLeft - strip.clientWidth / 2 + cur.offsetWidth / 2;
  }

  function gotoHole(i) {
    if (i < 0 || i >= holeCount()) return;
    S.play.hole = i;
    S.play.draft = null;
    S.play.draftPutts = undefined;
    renderPlay();
  }

  // Posts as the player on this phone; in a scramble the server puts it on their team's card.
  async function saveHole(p, card, h, score, putts, btn) {
    const cred = S.devicePlayers.find((d) => d.id === p.id);
    if (!cred) return;
    btn.disabled = true;
    btn.classList.add("busy");
    try {
      await api("/api/score", { playerId: p.id, token: cred.token, hole: h, score, putts });
      const par = S.state.tournament.pars[h];
      if (score == null) toast(`Hole ${holeLabel(h)} cleared`);
      else {
        const d = score - par;
        const cheer = score === 1 ? "Drinks are on you." : d <= -2 ? "Take a bow." : d === -1 ? "Nice one." : d === 0 ? "Solid." : d === 1 ? "Shake it off." : "On to the next one.";
        toast(`${resultName(score, par)} on ${holeLabel(h)}. ${cheer}`, d < 0 ? "good" : "");
      }
      S.play.draft = null;
      S.play.draftPutts = undefined;
      if (score != null && h < holeCount() - 1) S.play.hole = h + 1;
      // The live stream will re-render with the saved score; render now for snappiness too.
      const target = card.isTeam ? S.state.teams.find((x) => x.id === card.id) : S.state.players.find((x) => x.id === p.id);
      if (target) { target.scores[h] = score; target.putts[h] = score == null ? null : putts; }
      renderPlay();
      } catch (err) {
      toast(err.message, "bad");
      btn.disabled = false;
      btn.classList.remove("busy");
    }
  }

  // ----- Join -----
  function renderJoin(entering) {
    const el = $("#view-join");
    if (!entering && el.querySelector(".join")) return; // don't clobber typing on live updates
    const t = S.state.tournament;
    const onDevice = S.devicePlayers
      .map((d) => S.state.players.find((p) => p.id === d.id))
      .filter(Boolean);
    el.innerHTML = `
      <div class="join">
        <div class="join-hero">
          <p class="eyebrow">${esc(t.name)}</p>
          <h2>${onDevice.length ? "Add another player" : "Join the field"}</h2>
          <p>${onDevice.length
            ? `Keeping score for your group? Add up to ${MAX_PER_PHONE} players on this phone and switch between them on My Round. Only this phone can post their scores.`
            : "Put your name on the board. You'll post your own scores hole by hole and everyone sees them live."}</p>
        </div>
        ${t.locked ? `<p class="locked-note">Registration is closed. The host has locked the leaderboard.</p>` : `
        <form class="form" id="join-form" novalidate>
          <label class="field">
            <span>Player name <em>*</em></span>
            <input name="name" autocomplete="name" maxlength="32" required placeholder="e.g. Bobby Jones">
          </label>
          ${t.handicaps ? `<label class="field">
            <span>Handicap <small>optional, for net scoring</small></span>
            <input name="handicap" inputmode="decimal" placeholder="e.g. 12.4">
          </label>` : ""}
          ${S.state.teams.length ? `<label class="field">
            <span>Team ${teamFormat() ? "<em>*</em>" : "<small>optional</small>"}</span>
            <select name="teamId">
              <option value="">${teamFormat() ? "Pick your team" : "No team"}</option>
              ${S.state.teams.map((tm) => `<option value="${tm.id}" ${tm.id === teamOf(onDevice.find((x) => x.id === S.active))?.id ? "selected" : ""}>${esc(tm.name)}</option>`).join("")}
            </select>
          </label>` : ""}
          <p class="form-error" id="join-error" role="alert"></p>
          <button class="btn btn-gold btn-block" type="submit">${onDevice.length ? "Add Player" : "Tee It Up"}</button>
        </form>`}
        ${onDevice.length ? `
          <div class="on-device">
            <h3 class="section-title">On this phone</h3>
            <ul>${onDevice.map((p) => `<li><span>${esc(p.name)}</span><a class="link-small" href="#/play" data-go="${p.id}">Score</a></li>`).join("")}</ul>
          </div>` : ""}
      </div>`;

    el.querySelectorAll("[data-go]").forEach((a) => a.addEventListener("click", () => setActive(a.dataset.go)));
    const form = $("#join-form", el);
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const err = $("#join-error", el);
      err.textContent = "";
      const name = String(fd.get("name") || "").trim();
      if (!name) { err.textContent = "Enter a name."; return; }
      const teamId = String(fd.get("teamId") || "");
      if (teamFormat() && S.state.teams.length && !teamId) { err.textContent = "Pick your team."; return; }
      const btn = form.querySelector("button");
      btn.disabled = true;
      try {
        const res = await api("/api/join", { name, handicap: String(fd.get("handicap") || "").trim(), teamId });
        claimPlayer(res.player.id, res.token);
        toast(`Welcome to the field, ${res.player.name}.`, "good");
        location.hash = "#/play";
      } catch (ex) {
        err.textContent = ex.message;
        btn.disabled = false;
      }
    });
  }

  // ----- Admin -----
  function renderAdmin(entering) {
    const el = $("#view-admin");
    if (!S.pin) {
      if (!entering && el.querySelector("#pin-form")) return;
      el.innerHTML = `
        <div class="admin-login">
          <h2>Tournament host</h2>
          <p>Enter the admin PIN shown in the server console when it started.</p>
          <form id="pin-form" class="form" novalidate>
            <label class="field"><span>Admin PIN</span><input name="pin" type="password" inputmode="numeric" autocomplete="current-password" required></label>
            <p class="form-error" role="alert"></p>
            <button class="btn btn-gold btn-block" type="submit">Unlock</button>
          </form>
        </div>`;
      const form = $("#pin-form", el);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const pin = String(new FormData(form).get("pin") || "");
        try {
          await api("/api/admin", { pin, action: "login" });
          S.pin = pin;
          store.session.set("lb.pin", pin);
          renderAdmin(true);
        } catch (ex) {
          form.querySelector(".form-error").textContent = ex.message;
        }
      });
      return;
    }

    if (entering || !el.querySelector(".admin")) {
      el.innerHTML = `
        <div class="admin">
          <div class="admin-head">
            <h2>Tournament host</h2>
            <button type="button" class="btn btn-ghost btn-sm" id="admin-lock">Lock Admin</button>
          </div>
          <div class="admin-grid">
            <section class="panel" id="panel-invite"></section>
            <section class="panel" id="panel-settings"></section>
          </div>
          <section class="panel" id="panel-teams"></section>
          <section class="panel" id="panel-players"></section>
          <section class="panel" id="panel-scores"></section>
          <section class="panel" id="panel-course"></section>
          <section class="panel panel-danger" id="panel-danger"></section>
        </div>`;
      $("#admin-lock", el).addEventListener("click", () => {
        S.pin = null;
        store.session.set("lb.pin", null);
        renderAdmin(true);
      });
      S.adminDirty.clear();
      renderInvite();
      renderSettings();
      renderCourse();
      renderDanger();
    }
    renderTeamsPanel();
    renderPlayersPanel();
    renderScoresPanel();
  }

  function renderTeamsPanel() {
    const el = $("#panel-teams");
    if (!el || (el.contains(document.activeElement) && document.activeElement.tagName === "INPUT")) return;
    const teams = S.state.teams;
    el.innerHTML = `
      <h3 class="section-title">Teams <span class="count">${teams.length}</span></h3>
      <p class="muted">Format: <b>${FORMAT_LABELS[fmt()]}</b> (change it under Tournament). Players pick their team when they join; you can move them in the Players list below.</p>
      <form class="form form-inline team-form" id="team-form" novalidate>
        <label class="field"><span>Team name <em>*</em></span><input name="name" maxlength="32" required placeholder="e.g. Eagles"></label>
        <button class="btn btn-gold" type="submit">Add Team</button>
      </form>
      ${teams.length ? `<ul class="plist">${teams.map((tm) => {
        const members = S.state.players.filter((p) => p.teamId === tm.id);
        return `<li data-team="${tm.id}">
          <div class="pl-main"><span class="pname">${teamFormat() ? teamDot(tm.id) : ""}${esc(tm.name)}</span><span class="muted">${members.map((m) => esc(m.name)).join(", ") || "No players yet"}</span></div>
          <div class="pl-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-act="rename">Rename</button>
            <button type="button" class="btn btn-danger btn-sm" data-act="remove">Remove</button>
          </div>
        </li>`;
      }).join("")}</ul>` : `<p class="muted">No teams yet.</p>`}`;
    const form = $("#team-form", el);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = String(new FormData(form).get("name") || "").trim();
      if (!name) { toast("Enter a team name", "bad"); return; }
      try { await adminApi("addTeam", { name }); form.reset(); document.activeElement?.blur(); toast(`${name} added`, "good"); }
      catch (ex) { adminError(ex); }
    });
    el.querySelectorAll("li[data-team]").forEach((li) => {
      const tm = S.state.teams.find((x) => x.id === li.dataset.team);
      li.querySelector('[data-act="rename"]').addEventListener("click", async () => {
        const name = prompt("Team name", tm.name);
        if (!name || name.trim() === tm.name) return;
        try { await adminApi("renameTeam", { teamId: tm.id, name }); toast("Team renamed", "good"); } catch (ex) { adminError(ex); }
      });
      li.querySelector('[data-act="remove"]').addEventListener("click", async () => {
        if (!confirm(`Remove ${tm.name}? Its players stay on the board without a team${fmt() === "scramble" ? ", and the team's scramble scores are deleted" : ""}.`)) return;
        try { await adminApi("removeTeam", { teamId: tm.id }); toast(`${tm.name} removed`); } catch (ex) { adminError(ex); }
      });
    });
  }

  const siteUrl = () => `${location.origin}/`;

  function renderInvite() {
    const el = $("#panel-invite");
    el.innerHTML = `
      <h3 class="section-title">Invite players</h3>
      <p class="muted">Share this link or put the QR code on the first tee.</p>
      <div class="invite">
        <div class="qr" id="qr" aria-label="QR code for the leaderboard"></div>
        <div class="invite-side">
          <code class="url">${esc(siteUrl())}</code>
          <div class="btn-row">
            <button type="button" class="btn btn-gold btn-sm" id="copy-url">Copy Link</button>
            <a class="btn btn-ghost btn-sm" href="#/tv">Clubhouse TV</a>
          </div>
        </div>
      </div>`;
    $("#copy-url", el).addEventListener("click", () => copy(siteUrl(), "Link copied"));
    drawQr($("#qr", el), siteUrl());
  }

  function drawQr(target, text) {
    const draw = () => {
      if (typeof window.qrcode !== "function") { target.hidden = true; return; }
      const qr = window.qrcode(0, "M");
      qr.addData(text);
      qr.make();
      target.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    };
    if (typeof window.qrcode === "function") draw();
    else window.addEventListener("load", draw, { once: true });
  }

  async function copy(text, msg) {
    try { await navigator.clipboard.writeText(text); toast(msg, "good"); }
    catch { window.prompt("Copy this:", text); }
  }

  function renderSettings() {
    const t = S.state.tournament;
    const el = $("#panel-settings");
    el.innerHTML = `
      <h3 class="section-title">Tournament</h3>
      <form class="form" id="settings-form">
        <label class="field"><span>Name</span><input name="name" maxlength="48" value="${esc(t.name)}"></label>
        <label class="field"><span>Subtitle</span><input name="subtitle" maxlength="64" value="${esc(t.subtitle)}"></label>
        <label class="switch">
          <input type="checkbox" name="locked" ${t.locked ? "checked" : ""}>
          <span class="switch-ui" aria-hidden="true"></span>
          <span>Lock scoring <small>marks the board final; players can no longer post</small></span>
        </label>
        <label class="switch">
          <input type="checkbox" name="handicaps" ${t.handicaps ? "checked" : ""}>
          <span class="switch-ui" aria-hidden="true"></span>
          <span>Handicap scoring <small>adds net scores and asks players for a handicap; off means handicaps are ignored</small></span>
        </label>
        <label class="switch">
          <input type="checkbox" name="putts" ${t.putts ? "checked" : ""}>
          <span class="switch-ui" aria-hidden="true"></span>
          <span>Track putts <small>adds optional putt buttons to score entry and putts to scorecards</small></span>
        </label>
        <fieldset class="radio-group">
          <legend>Format</legend>
          <label><input type="radio" name="format" value="individual" ${fmt() === "individual" ? "checked" : ""}> <span>Individual <small>everyone plays their own ball; teams (if any) get a total</small></span></label>
          <label><input type="radio" name="format" value="bestball" ${fmt() === "bestball" ? "checked" : ""}> <span>Best ball <small>own ball; a team's score on each hole is its lowest</small></span></label>
          <label><input type="radio" name="format" value="scramble" ${fmt() === "scramble" ? "checked" : ""}> <span>Scramble <small>each team posts one score per hole</small></span></label>
        </fieldset>
        <label class="switch">
          <input type="checkbox" name="skins" ${t.skins ? "checked" : ""}>
          <span class="switch-ui" aria-hidden="true"></span>
          <span>Skins game <small>adds a Skins page: lowest score on each hole wins a skin (team vs team in Best ball and Scramble)</small></span>
        </label>
        <fieldset class="radio-group">
          <legend>Skins ties</legend>
          <label><input type="radio" name="skinsTies" value="carry" ${!["point", "split"].includes(t.skinsTies) ? "checked" : ""}> <span>Carry over <small>the skin rolls to the next hole</small></span></label>
          <label><input type="radio" name="skinsTies" value="point" ${t.skinsTies === "point" ? "checked" : ""}> <span>Whole skin each <small>every tied team (or player) gets a full skin</small></span></label>
          <label><input type="radio" name="skinsTies" value="split" ${t.skinsTies === "split" ? "checked" : ""}> <span>Split equally <small>tied teams share the skin: a 2-way tie is ½ each</small></span></label>
        </fieldset>
        <button class="btn btn-gold btn-sm" type="submit">Save</button>
      </form>`;
    const form = $("#settings-form", el);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      try {
        await adminApi("setSettings", { name: fd.get("name"), subtitle: fd.get("subtitle"), locked: fd.get("locked") === "on", handicaps: fd.get("handicaps") === "on", putts: fd.get("putts") === "on", skins: fd.get("skins") === "on", skinsTies: fd.get("skinsTies"), format: fd.get("format") });
        toast("Tournament saved", "good");
      } catch (ex) { adminError(ex); }
    });
  }

  function adminError(ex) {
    toast(ex.message, "bad");
    if (/PIN/i.test(ex.message)) { S.pin = null; store.session.set("lb.pin", null); renderAdmin(true); }
  }

  function renderPlayersPanel() {
    const el = $("#panel-players");
    if (!el || el.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    const t = S.state.tournament;
    const players = [...S.state.players].sort((a, b) => a.name.localeCompare(b.name));
    el.innerHTML = `
      <h3 class="section-title">Players <span class="count">${players.length}</span></h3>
      <form class="form form-inline" id="add-form" novalidate>
        <label class="field"><span>Player name <em>*</em></span><input name="name" maxlength="32" required></label>
        <label class="field field-sm"><span>Handicap</span><input name="handicap" inputmode="decimal"></label>
        <button class="btn btn-gold" type="submit">Add Player</button>
      </form>
      ${players.length ? `
      <ul class="plist">
        ${players.map((p) => {
          const st = playerStats(p, t);
          return `<li data-id="${p.id}">
            <div class="pl-main">
              <span class="pname">${esc(p.name)}</span>
              <span class="muted">${p.handicap != null ? `HCP ${p.handicap} · ` : ""}${st.thru ? `thru ${st.thru}, ${fmtToPar(st.toParG)}` : "not started"}</span>
            </div>
            <div class="pl-actions">
              ${S.state.teams.length ? `<select class="team-select" data-act="team" aria-label="Team for ${esc(p.name)}">
                <option value="">No team</option>
                ${S.state.teams.map((tm) => `<option value="${tm.id}" ${tm.id === p.teamId ? "selected" : ""}>${esc(tm.name)}</option>`).join("")}
              </select>` : ""}
              <button type="button" class="btn btn-ghost btn-sm" data-act="edit">Edit</button>
              <button type="button" class="btn btn-ghost btn-sm" data-act="link" title="Copy a link that lets a phone post scores for this player">Phone Link</button>
              <button type="button" class="btn btn-danger btn-sm" data-act="remove">Remove</button>
            </div>
          </li>`;
        }).join("")}
      </ul>` : `<p class="muted">No players yet. Add them here or have them join from their phones.</p>`}`;

    const form = $("#add-form", el);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const name = String(fd.get("name") || "").trim();
      if (!name) { toast("Enter a name", "bad"); return; }
      try {
        await adminApi("addPlayer", { name, handicap: String(fd.get("handicap") || "").trim() });
        form.reset();
        document.activeElement?.blur();
        toast(`${name} added`, "good");
      } catch (ex) { adminError(ex); }
    });

    el.querySelectorAll(".plist li").forEach((li) => {
      const p = S.state.players.find((x) => x.id === li.dataset.id);
      li.querySelector('[data-act="team"]')?.addEventListener("change", async (e) => {
        try { await adminApi("setPlayerTeam", { playerId: p.id, teamId: e.target.value }); toast(`${p.name} moved`, "good"); }
        catch (ex) { adminError(ex); }
      });
      li.querySelector('[data-act="remove"]').addEventListener("click", async () => {
        if (!confirm(`Remove ${p.name} and all their scores?`)) return;
        try { await adminApi("removePlayer", { playerId: p.id }); toast(`${p.name} removed`); } catch (ex) { adminError(ex); }
      });
      li.querySelector('[data-act="link"]').addEventListener("click", async () => {
        try {
          const { token } = await adminApi("playerLink", { playerId: p.id });
          copy(`${siteUrl()}#/claim/${p.id}/${encodeURIComponent(token)}`, `Scoring link for ${p.name} copied`);
        } catch (ex) { adminError(ex); }
      });
      li.querySelector('[data-act="edit"]').addEventListener("click", () => {
        li.innerHTML = `
          <form class="form form-inline edit-form">
            <label class="field"><span>Name</span><input name="name" maxlength="32" value="${esc(p.name)}"></label>
            <label class="field field-sm"><span>Handicap</span><input name="handicap" inputmode="decimal" value="${p.handicap ?? ""}"></label>
            <button class="btn btn-gold btn-sm" type="submit">Save</button>
            <button class="btn btn-ghost btn-sm" type="button" data-cancel>Cancel</button>
          </form>`;
        const f = li.querySelector("form");
        f.querySelector("input").focus();
        f.querySelector("[data-cancel]").addEventListener("click", () => { document.activeElement?.blur(); renderPlayersPanel(); });
        f.addEventListener("submit", async (e) => {
          e.preventDefault();
          const fd = new FormData(f);
          try {
            await adminApi("updatePlayer", { playerId: p.id, name: fd.get("name"), handicap: String(fd.get("handicap") || "").trim() });
            document.activeElement?.blur();
            toast("Player updated", "good");
            renderPlayersPanel();
          } catch (ex) { adminError(ex); }
        });
      });
    });
  }

  function renderScoresPanel() {
    const el = $("#panel-scores");
    if (!el) return;
    if (S.adminDirty.size || (el.contains(document.activeElement) && document.activeElement.tagName === "INPUT")) {
      // Keep the host's in-progress edits; just flag that fresh scores arrived.
      const note = $("#grid-status", el);
      if (note && S.adminDirty.size) note.textContent = `${S.adminDirty.size} unsaved change${S.adminDirty.size > 1 ? "s" : ""}. New scores arrived; saving keeps everyone else's.`;
      return;
    }
    const t = S.state.tournament;
    if (S.adminNine >= nineCount()) S.adminNine = 0;
    // In a scramble the scores live on the team cards, so that's what the host edits.
    const kind = fmt() === "scramble" ? "team" : "player";
    const players = [...(kind === "team" ? S.state.teams : S.state.players)].sort((a, b) => a.name.localeCompare(b.name));
    el.innerHTML = `
      <div class="panel-bar">
        <h3 class="section-title">Edit ${kind === "team" ? "team " : ""}scores</h3>
        ${players.length ? `<div class="seg half-toggle" role="group" aria-label="Holes shown">
          ${ninesHtml((k) => `<button type="button" data-nine="${k}" aria-pressed="${S.adminNine === k}">${roundCount() > 1 ? `R${roundOf(9 * k) + 1} ` : ""}${holeNo(9 * k)}–${holeNo(9 * k + 8)}</button>`)}
        </div>` : ""}
      </div>
      ${!players.length && kind === "team" ? `<p class="muted">Add teams to edit their scramble scores.</p>` : ""}
      ${players.length ? `
      <style>@media (max-width: 760px) {${Array.from({ length: nineCount() }, (_, k) =>
        `.grid-scroll[data-nine="${k}"] :is(${Array.from({ length: nineCount() }, (_, j) => j).filter((j) => j !== k).map((j) => `.n${j}`).join(", ") || ".none"}) { display: none; }`).join("")}}</style>
      <div class="grid-scroll" data-nine="${S.adminNine}">
        <table class="grid">
          <thead><tr><th class="g-name">${kind === "team" ? "Team" : "Player"}</th>${t.pars.map((_, i) => `<th class="n${Math.floor(i / 9)}${roundCount() > 1 && i && i % roundLen() === 0 ? " rstart" : ""}" title="Hole ${holeLabel(i)}">${holeNo(i)}</th>`).join("")}</tr>
          <tr class="par-row"><td class="g-name">Par</td>${t.pars.map((p, i) => `<td class="n${Math.floor(i / 9)}">${p}</td>`).join("")}</tr></thead>
          <tbody>
            ${players.map((p) => `<tr><th class="g-name" scope="row">${esc(p.name)}</th>${p.scores.map((s, i) =>
              `<td class="n${Math.floor(i / 9)}"><input class="gcell" inputmode="numeric" maxlength="2" data-kind="${kind}" data-pid="${p.id}" data-hole="${i}" value="${s ?? ""}" aria-label="${esc(p.name)} hole ${holeLabel(i)}"></td>`).join("")}</tr>`).join("")}
          </tbody>
        </table>
      </div>
      <div class="grid-foot">
        <span class="muted" id="grid-status">No unsaved changes.</span>
        <button type="button" class="btn btn-gold" id="grid-save" disabled>Save Scores</button>
      </div>` : `<p class="muted">Add players to edit their scores.</p>`}`;

    el.querySelectorAll("button[data-nine]").forEach((btn) => btn.addEventListener("click", () => {
      S.adminNine = +btn.dataset.nine;
      el.querySelector(".grid-scroll").dataset.nine = S.adminNine;
      el.querySelectorAll("button[data-nine]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
    }));
    el.querySelectorAll(".gcell").forEach((inp) => {
      inp.addEventListener("input", () => {
        inp.value = inp.value.replace(/\D/g, "").slice(0, 2);
        const key = `${inp.dataset.kind}:${inp.dataset.pid}:${inp.dataset.hole}`;
        const p = (inp.dataset.kind === "team" ? S.state.teams : S.state.players).find((x) => x.id === inp.dataset.pid);
        const orig = p?.scores[+inp.dataset.hole];
        const val = inp.value === "" ? null : +inp.value;
        if (val === (orig ?? null)) S.adminDirty.delete(key); else S.adminDirty.set(key, val);
        inp.classList.toggle("dirty", S.adminDirty.has(key));
        const n = S.adminDirty.size;
        $("#grid-status", el).textContent = n ? `${n} unsaved change${n > 1 ? "s" : ""}.` : "No unsaved changes.";
        $("#grid-save", el).disabled = !n;
      });
      inp.addEventListener("keydown", (e) => {
        const moves = { ArrowRight: [0, 1], ArrowLeft: [0, -1], ArrowDown: [1, 0], ArrowUp: [-1, 0], Enter: [1, 0] };
        const m = moves[e.key];
        if (!m) return;
        const cells = [...el.querySelectorAll(".gcell")];
        const idx = cells.indexOf(inp);
        const target = cells[idx + m[0] * holeCount() + m[1]];
        if (target) { e.preventDefault(); target.focus(); target.select(); }
      });
      inp.addEventListener("focus", () => inp.select());
    });
    $("#grid-save", el)?.addEventListener("click", async () => {
      const changes = [...S.adminDirty].map(([k, score]) => {
        const [kind, id, hole] = k.split(":");
        return kind === "team" ? { teamId: id, hole: +hole, score } : { playerId: id, hole: +hole, score };
      });
      try {
        await adminApi("setScores", { changes });
        S.adminDirty.clear();
        document.activeElement?.blur();
        toast(`Saved ${changes.length} score${changes.length > 1 ? "s" : ""}`, "good");
        renderScoresPanel();
      } catch (ex) { adminError(ex); }
    });
  }

  // Default stroke index for a course of n holes: keeps the first nine's order of difficulty and
  // spreads the hardest holes evenly across the nines.
  function spreadIndex(n, si) {
    const first = si.slice(0, 9);
    const rank = first.map((v) => first.filter((x) => x < v).length); // 0 = hardest of the nine
    const nines = n / 9;
    return Array.from({ length: n }, (_, i) => rank[i % 9] * nines + Math.floor(i / 9) + 1);
  }
  // Every round gets its own index 1..per, built from the first nine's order.
  const roundsIndex = (per, rounds, si) => Array.from({ length: rounds }, () => spreadIndex(per, si)).flat();

  function renderCourse(draft) {
    const t = S.state.tournament;
    const pars = draft?.pars ?? t.pars;
    const si = draft?.strokeIndex ?? holeIndex(t);
    const rounds = draft?.rounds ?? (t.rounds || 1);
    const n = pars.length;
    const per = n / rounds; // holes per round
    const el = $("#panel-course");
    const label = rounds > 1 ? `${rounds} rounds × ${per} holes (${n} in all)` : `${n} holes`;
    el.innerHTML = `
      <div class="panel-bar">
        <h3 class="section-title">Course</h3>
      </div>
      <div class="course-pickers">
        <div class="picker"><span class="picker-label">Holes per round</span>
          <div class="seg holes-toggle" role="group" aria-label="Holes per round">
            ${[9, 18, 27, 36].map((c) => `<button type="button" data-per="${c}" aria-pressed="${c === per}">${c}</button>`).join("")}
          </div>
        </div>
        <div class="picker"><span class="picker-label">Rounds <small>e.g. 2 for Sat + Sun</small></span>
          <div class="seg holes-toggle" role="group" aria-label="Rounds">
            ${[1, 2, 3, 4].map((c) => `<button type="button" data-rounds="${c}" aria-pressed="${c === rounds}">${c}</button>`).join("")}
          </div>
        </div>
      </div>
      <p class="muted">${label}. Pars set the scoring. ${per > 18 ? "Holes past 18 start with the same pars as the first nine; change any that differ. " : ""}${rounds > 1 ? "Later rounds start as copies of Round 1. " : ""}Stroke index (1 = hardest hole) is only used for handicap scoring${rounds > 1 ? `; each round has its own, 1–${per}, straight off that course's scorecard` : ""}.</p>
      ${draft ? `<p class="locked-note">Not saved yet. Check the pars below, then tap Save course.</p>` : ""}
      <form id="course-form">
        <div class="grid-scroll">
          <table class="grid course">
            <thead>
              ${rounds > 1 ? `<tr class="round-row"><th class="g-name"></th>${Array.from({ length: rounds }, (_, r) => `<th colspan="${per}" class="rstart">Round ${r + 1}</th>`).join("")}<th></th></tr>` : ""}
              <tr><th class="g-name">Hole</th>${pars.map((_, i) => `<th class="${i % per === 0 && i ? "rstart" : ""}">${(i % per) + 1}</th>`).join("")}<th>Tot</th></tr>
            </thead>
            <tbody>
              <tr><th class="g-name" scope="row">Par</th>${pars.map((p, i) => `<td class="${i % per === 0 && i ? "rstart" : ""}"><input class="gcell" name="par${i}" inputmode="numeric" maxlength="1" value="${p}" aria-label="Par, round ${Math.floor(i / per) + 1} hole ${(i % per) + 1}"></td>`).join("")}<td class="course-tot" id="par-total">${sum(pars)}</td></tr>
              <tr><th class="g-name" scope="row">Index</th>${si.map((x, i) => `<td class="${i % per === 0 && i ? "rstart" : ""}"><input class="gcell" name="si${i}" inputmode="numeric" maxlength="2" value="${x}" aria-label="Stroke index, round ${Math.floor(i / per) + 1} hole ${(i % per) + 1}"></td>`).join("")}<td></td></tr>
            </tbody>
          </table>
        </div>
        <div class="btn-row course-copy">
          ${per > 9 ? `<button type="button" class="btn btn-ghost btn-sm" id="copy-nine">Same 9 each loop: copy <span class="nowrap">holes 1–9</span></button>` : ""}
          ${rounds > 1 ? `<button type="button" class="btn btn-ghost btn-sm" id="copy-round">Same course every round: copy <span class="nowrap">Round 1</span></button>` : ""}
        </div>
        <div class="grid-foot">
          <span class="muted" id="nine-totals"></span>
          <button class="btn btn-gold" type="submit">Save Course</button>
        </div>
      </form>`;
    const form = $("#course-form", el);
    const read = (prefix) => Array.from({ length: n }, (_, i) => form[`${prefix}${i}`].value);
    const totals = () => {
      const ps = read("par").map((v) => +v || 0);
      $("#par-total", el).textContent = sum(ps);
      $("#nine-totals", el).textContent = rounds > 1
        ? Array.from({ length: rounds }, (_, r) => `R${r + 1} ${sum(ps.slice(r * per, (r + 1) * per))}`).join(" · ")
        : Array.from({ length: n / 9 }, (_, k) => `${NINE_LABELS[k]} ${sum(ps.slice(9 * k, 9 * k + 9))}`).join(" · ");
    };
    totals();
    form.addEventListener("input", totals);
    // Build a new layout: round 1 keeps its pars, and new rounds start as copies of round 1.
    const relayout = (newPer, newRounds) => {
      const cur = read("par").map((v) => +v || 4);
      const parAt = (r, h) => (newPer === per && r < rounds ? cur[r * per + h] : cur[h] ?? cur[h % per]);
      const total = newPer * newRounds;
      renderCourse({
        pars: Array.from({ length: total }, (_, i) => parAt(Math.floor(i / newPer), i % newPer)),
        strokeIndex: total === t.pars.length && newRounds === (t.rounds || 1) ? holeIndex(t)
          : newPer === per ? Array.from({ length: newRounds }, (_, r) => read("si").map(Number).slice((r < rounds ? r : 0) * per, ((r < rounds ? r : 0) + 1) * per)).flat()
          : roundsIndex(newPer, newRounds, read("si").map(Number)),
        rounds: newRounds,
      });
    };
    el.querySelectorAll("[data-per]").forEach((b) => b.addEventListener("click", () => { if (+b.dataset.per !== per) relayout(+b.dataset.per, rounds); }));
    el.querySelectorAll("[data-rounds]").forEach((b) => b.addEventListener("click", () => { if (+b.dataset.rounds !== rounds) relayout(per, +b.dataset.rounds); }));
    // For a 9-hole course played several times: every nine gets the same pars and difficulty order.
    $("#copy-nine", el)?.addEventListener("click", () => {
      const first = read("par").slice(0, 9);
      renderCourse({ pars: Array.from({ length: n }, (_, i) => first[i % 9]), strokeIndex: roundsIndex(per, rounds, read("si").map(Number)), rounds });
    });
    $("#copy-round", el)?.addEventListener("click", () => {
      const first = read("par").slice(0, per), firstSi = read("si").map(Number).slice(0, per);
      renderCourse({ pars: Array.from({ length: n }, (_, i) => first[i % per]), strokeIndex: Array.from({ length: n }, (_, i) => firstSi[i % per]), rounds });
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const cards = [...S.state.players, ...S.state.teams];
      const lost = cards.filter((p) => p.scores.slice(n).some((x) => x != null)).length;
      if (lost && !confirm(`Shortening the course to ${n} holes deletes scores past hole ${n} for ${lost} player${lost > 1 ? "s or teams" : " or team"}. Continue?`)) return;
      if (rounds !== (t.rounds || 1) && cards.some((p) => p.scores.some((x) => x != null)) &&
          !confirm("Scores already posted stay on the same hole numbers overall, so changing rounds can move them into a different round. Continue?")) return;
      try {
        await adminApi("setCourse", { pars: read("par"), strokeIndex: read("si"), rounds });
        toast(`Course saved: ${label}`, "good");
        renderCourse();
      } catch (ex) { adminError(ex); }
    });
  }

  function renderDanger() {
    const el = $("#panel-danger");
    el.innerHTML = `
      <h3 class="section-title">Start over</h3>
      <div class="danger-row">
        <div><b>Clear all scores</b><p class="muted">Keeps players and course. Use between rounds.</p></div>
        <button type="button" class="btn btn-danger" id="reset-scores">Clear Scores</button>
      </div>
      <div class="danger-row">
        <div><b>Reset tournament</b><p class="muted">Removes every player, score and setting.</p></div>
        <button type="button" class="btn btn-danger" id="reset-all">Reset Everything</button>
      </div>`;
    $("#reset-scores", el).addEventListener("click", async () => {
      if (!confirm("Clear every score for every player?")) return;
      try { await adminApi("resetScores"); toast("Scores cleared"); } catch (ex) { adminError(ex); }
    });
    $("#reset-all", el).addEventListener("click", async () => {
      if (prompt('This deletes everything. Type RESET to confirm.') !== "RESET") return;
      try {
        await adminApi("resetAll");
        toast("Tournament reset");
        renderAdmin(true);
      } catch (ex) { adminError(ex); }
    });
  }

  // ----- Clubhouse TV -----
  // A 16:9 broadcast screen with no scrolling: a masthead with live counters and the join QR, the
  // leaderboard sized to its rows, and below it the race chart (alternating with the skins matrix)
  // beside the course ticker. Every 12 seconds the lower-left panel (and long boards) rotate.
  function renderTv(entering) {
    const el = $("#view-tv");
    if (S.tvReplay) { S.tvReplay.stop(); S.tvReplay = null; }
    S.replayPending = false;
    const state = S.state;
    const t = state.tournament;
    const mode = effectiveMode();
    const rows = computeBoard(state, mode);
    const view = holeView(rows); // multi-day: the round being played now
    const multi = roundCount() > 1;
    const perPage = Math.max(3, Math.floor((window.innerHeight * 0.44 - 52) / 60));
    const boardPages = Math.max(1, Math.ceil(rows.length / perPage));
    const pageRows = rows.slice((S.tvPage % boardPages) * perPage, ((S.tvPage % boardPages) + 1) * perPage);
    const sk = t.skins ? computeSkins(state) : null;
    const rc = rows.some((r) => r.thru) ? computeRecap(state, view.round) : null;
    const panels = [rc && rc.series.length ? "race" : null, sk && sk.field.length >= 2 ? "skins" : null].filter(Boolean);
    const panel = panels.length ? panels[S.tvPage % panels.length] : null;
    // The race replays from the first tee when TV mode opens, each time it rotates back in, and every
    // fourth turn when it's the only panel. Live score updates just redraw it finished.
    const replay = panel === "race" && (S.tvLastPanel == null || (entering === "tick" && (S.tvLastPanel !== "race" || S.tvPage % 4 === 0)));
    S.tvLastPanel = panel;

    // Field counters for the masthead.
    let birdies = 0, eagles = 0;
    (fmt() === "scramble" ? rows.map((r) => r.p) : state.players).forEach((p) => p.scores.forEach((x, i) => {
      if (x == null) return;
      const d = x - t.pars[i];
      if (d === -1) birdies++; else if (x === 1 || d <= -2) eagles++;
    }));
    const live = rows.filter((r) => r.thru && r.thru < holeCount()).length;
    const status = t.locked ? "Final" : !rows.some((r) => r.thru) ? "Starting soon" : `${multi ? `Round ${view.round + 1} · ` : ""}${live ? `${live} on course` : "Round complete"}`;
    const counter = (label, val, cls = "") => `<div class="tv-count"><span>${label}</span><b class="${cls}">${val}</b></div>`;

    const nineHeads = (a) => `${holeHeads(a, a + 9)}`;
    const nines = Array.from({ length: view.len / 9 }, (_, k) => view.start + 9 * k);
    const shots = rc ? rc.shots : [];
    el.innerHTML = `
      <div class="tv">
        <header class="tv-mast">
          <div class="tv-title">
            <h1>${esc(t.name)}</h1>
            <p><span class="tv-status${t.locked ? "" : " is-live"}"><i></i>${status}</span>${t.subtitle ? `<span>${esc(t.subtitle)}</span>` : ""}${mode === "net" ? "<span>Net scores</span>" : ""}</p>
          </div>
          <div class="tv-counters">
            ${counter("Birdies", birdies, "tp-under")}
            ${counter("Eagles+", eagles)}
            ${sk ? counter(sk.carryMode ? "Skins pot" : "Skins won", sk.carryMode ? (sk.carry || "–") : fmtSkins(sk.standings.reduce((n, r) => n + r.skins, 0)), sk.carry ? "hot" : "") : counter(teamFormat() ? "Teams" : "Players", rows.length)}
          </div>
          <div class="tv-join"><div class="qr" id="tv-qr"></div><span><b>Scan to post scores</b><br>or follow along live</span></div>
        </header>

        <section class="tv-stage">
          ${rows.length ? `
          <table class="lb tv-lb">
            <thead>
              <tr><th class="c-pos">Pos</th><th class="c-player">${teamFormat() ? "Team" : "Player"}</th><th class="c-topar">To Par</th>${multi ? '<th class="c-today">Today</th>' : ""}<th class="c-thru">Thru</th>
                ${nines.map((a, k) => `${nineHeads(a)}<th class="hc c-sub">${NINE_LABELS[k]}</th>`).join("")}
                ${multi ? Array.from({ length: roundCount() }, (_, k) => `<th class="c-rd">R${k + 1}</th>`).join("") : ""}<th class="c-tot">${mode === "net" ? "Net" : "Tot"}</th></tr>
              <tr class="tv-par"><td class="c-pos"></td><td class="c-player">Par</td><td class="c-topar"></td>${multi ? '<td class="c-today"></td>' : ""}<td class="c-thru"></td>
                ${nines.map((a) => `${t.pars.slice(a, a + 9).map((p) => `<td class="hc">${p}</td>`).join("")}<td class="hc c-sub">${sum(t.pars.slice(a, a + 9))}</td>`).join("")}
                ${multi ? Array.from({ length: roundCount() }, (_, k) => `<td class="c-rd">${sum(t.pars.slice(k * roundLen(), (k + 1) * roundLen()))}</td>`).join("") : ""}<td class="c-tot">${sum(t.pars)}</td></tr>
            </thead>
            <tbody>
              ${pageRows.map((r) => `
                <tr class="row${S.flash.has(r.p.id) ? " flash" : ""}">
                  <td class="c-pos">${esc(r.pos)}</td>
                  <td class="c-player"><div class="unit">${r.p.isTeam ? crest(r.p.id, "lg") : ""}<span class="pname">${esc(r.p.name)}</span></div></td>
                  <td class="c-topar"><span class="${toParClass(r.toPar, r.thru > 0)}">${fmtToPar(r.toPar, r.thru > 0)}</span></td>
                  ${multi ? `<td class="c-today"><span class="${toParClass(todayToPar(r, mode), r.thru > 0)}">${fmtToPar(todayToPar(r, mode), r.thru > 0)}</span></td>` : ""}
                  <td class="c-thru">${thruLabel(r)}</td>
                  ${nines.map((a) => `${r.p.scores.slice(a, a + 9).map((x, j) => `<td class="hc">${x == null ? "" : `<span class="sc ${scoreClass(x, t.pars[a + j])}">${x}</span>`}</td>`).join("")}<td class="hc c-sub">${r.p.scores.slice(a, a + 9).some((x) => x != null) ? sum(r.p.scores.slice(a, a + 9).filter((x) => x != null)) : ""}</td>`).join("")}
                  ${multi ? r.rounds.map((rd) => `<td class="c-rd${rd.done ? "" : " partial"}">${rd.played ? rd.gross : ""}</td>`).join("") : ""}
                  <td class="c-tot">${r.thru ? r.total : ""}</td>
                </tr>`).join("")}
            </tbody>
          </table>
          ${boardPages > 1 ? `<p class="tv-pages">Page ${(S.tvPage % boardPages) + 1} of ${boardPages}</p>` : ""}` : `<p class="tv-empty">Waiting for the field to tee off…</p>`}
        </section>

        <section class="tv-lower">
          <div class="tv-panel tv-paper">
            ${panel === "race" ? `
              <header class="tv-panel-head"><h2>The Race</h2><span>${multi ? `Round ${view.round + 1} · ` : ""}running score by hole${rc.changes.length ? ` · ${rc.changes.length} lead change${rc.changes.length > 1 ? "s" : ""}` : ""}</span><b class="tv-race-hole" id="tv-race-hole"></b></header>
              <div class="tv-chart" id="tv-chart"></div>`
            : panel === "skins" ? `
              <header class="tv-panel-head"><h2>Skins</h2><span>${multi ? `Round ${view.round + 1} · ` : ""}${TIE_LABELS[sk.ties].toLowerCase()}${sk.carry ? ` · ${sk.carry} carrying` : ""}</span></header>
              <div class="tv-skins">${skinsMatrix(sk, view.round)}</div>
              <div class="tv-skins-board">${sk.standings.map((r) => `<span>${crest(r.p.id, "sm")}<b>${fmtSkins(r.skins)}</b></span>`).join("")}</div>`
            : `<p class="tv-empty">The race starts with the first score.</p>`}
          </div>
          <div class="tv-side">
            ${shots.length ? `
              <section class="ticker tv-shots"><header class="ticker-head"><h3>Shots of the round</h3></header>
                <ol>${shots.slice(-3).reverse().map((sh) => `<li class="ev-great"><span class="tk-mark"><span class="sc ${scoreClass(sh.x, sh.par)}">${sh.x}</span></span>${crest(sh.u.id, "sm")}<span class="ev-text"><b>${esc(sh.u.name)}</b> ${resultName(sh.x, sh.par).toLowerCase()} on No. ${sh.j + 1}</span></li>`).join("")}</ol>
              </section>` : ""}
            ${renderFeed(state, 12) || `<section class="ticker"><header class="ticker-head"><h3>Latest from the course</h3></header><p class="sk-empty">Scores appear here as they're posted.</p></section>`}
          </div>
        </section>
        <footer class="tv-foot"><span>${panels.length > 1 ? `Next: ${panel === "race" ? "skins" : "the race"}` : ""}</span><a class="pill-link" href="#/board"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>Exit TV mode</a></footer>
      </div>`;
    drawQr($("#tv-qr", el), siteUrl());
    const box = $("#tv-chart", el);
    if (box) {
      // Draw at 2/3 size and let the SVG scale up, so labels read from across the room.
      const k = 1.45;
      box.innerHTML = raceChart(rc, box.clientWidth / k, box.clientHeight / k);
      const svg = box.querySelector("svg");
      svg.removeAttribute("width"); svg.removeAttribute("height");
      if (replay && !reduceMotion()) {
        const lbl = $("#tv-race-hole", el);
        S.tvReplay = raceReplay(svg, rc, {
          perHole: Math.max(300, Math.min(520, 8000 / rc.len)),
          onTick: (h) => { lbl.textContent = h ? `Hole ${h}` : "First tee"; lbl.classList.add("on"); },
          onDone: () => { lbl.classList.remove("on"); if (S.replayPending && S.view === "tv") renderTv(); },
        });
        S.tvReplay.play();
      }
    }
    S.flash.clear();
  }

  setInterval(() => {
    if (S.view === "tv" && S.state) { S.tvPage++; renderTv("tick"); }
  }, 12000);

  // Keep relative times fresh.
  setInterval(() => {
    document.querySelectorAll("time[data-ts]").forEach((t) => { t.textContent = timeAgo(+t.dataset.ts); });
    if (S.state) renderLive();
  }, 20000);

  window.addEventListener("hashchange", route);
  let resizeT;
  window.addEventListener("resize", () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (S.view === "tv" && S.state) renderTv(); }, 200);
  });

  route();
  connect();
})();
