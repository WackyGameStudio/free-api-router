"use strict";

// ---------- constants ----------
const PRESET_LABELS = {
  groq: "Groq",
  cloudflare: "Cloudflare Workers AI",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  cohere: "Cohere",
  zhipu: "Zhipu BigModel",
  zai: "Z.ai",
  nvidia: "NVIDIA",
  custom: "직접 입력 (OpenAI 호환)",
};
const MODEL_HINTS = {
  groq: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"],
  cloudflare: ["@cf/google/gemma-4-26b-a4b-it", "@cf/zai-org/glm-4.7-flash", "@cf/openai/gpt-oss-20b", "@cf/openai/gpt-oss-120b", "@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/meta/llama-4-scout-17b-16e-instruct"],
  gemini: ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.6-flash"],
  openrouter: ["google/gemma-4-31b-it:free", "google/gemma-4-26b-a4b-it:free", "baidu/ernie-5.5-flash-preview:free", "inclusionai/ling-3.2-flash:free"],
  cohere: ["command-a-translate-08-2025", "command-a-03-2025"],
  zhipu: ["glm-4.7-flash", "glm-4-flash-250414"],
  zai: ["glm-4.7-flash", "glm-4.5-flash"],
  nvidia: ["mistralai/mistral-large-4-1t-a52b"],
  custom: [],
};
const KEY_ENV_HINTS = {
  groq: "GROQ_API_KEY",
  cloudflare: "CLOUDFLARE_API_TOKEN",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  cohere: "COHERE_API_KEY",
  zhipu: "ZHIPU_API_KEY",
  zai: "ZAI_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  custom: "",
};
const KEY_URLS = {
  groq: "https://console.groq.com/keys",
  cloudflare: "https://dash.cloudflare.com/?to=/:account/ai/workers-ai",
  gemini: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  cohere: "https://dashboard.cohere.com/api-keys",
  zhipu: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
  zai: "https://z.ai/manage-apikey/apikey-list",
  nvidia: "https://build.nvidia.com/settings/api-keys",
};
const LIMIT_FIELDS = [
  ["rpm", "분당 요청"],
  ["rpd", "일일 요청"],
  ["tpm", "분당 토큰"],
  ["tpd", "일일 토큰"],
  ["rpmonth", "월 요청"],
];
const REASONS = {
  daily_quota: "일일 한도 소진",
  monthly_quota: "월 한도 소진",
  rate_limited: "분당 한도 초과",
  payment_required: "크레딧 부족 (402)",
  forbidden_quota: "할당량 거부 (403)",
  unauthorized: "API 키 거부 (401)",
  forbidden: "접근 거부 (403)",
  "not_found (check baseUrl and model)": "모델 또는 주소 없음 (404)",
  "gone (model retired)": "모델 서비스 종료 (410)",
  network: "네트워크 오류",
  timeout: "응답 시간 초과",
  daily_request_limit: "설정한 일일 요청 수 도달",
  daily_token_limit: "설정한 일일 토큰 수 도달",
  monthly_request_limit: "설정한 월 요청 수 도달",
  minute_request_limit: "분당 요청 수 도달",
  minute_token_limit: "분당 토큰 수 도달",
  header_requests_exhausted: "남은 요청 0 (응답 헤더)",
  header_tokens_exhausted: "남은 토큰 0 (응답 헤더)",
  disabled_in_config: "꺼 둠",
  missing_api_key: "API 키 없음",
  manual_reset: "수동 해제",
  shape_mismatch: "문단 형식 불일치",
  ok: "정상",
};
const EXHAUSTED = new Set(["daily_quota", "monthly_quota", "payment_required", "forbidden_quota", "daily_request_limit", "daily_token_limit", "monthly_request_limit", "header_requests_exhausted"]);
const BROKEN = new Set(["unauthorized", "forbidden", "not_found (check baseUrl and model)", "gone (model retired)", "missing_api_key"]);

// ---------- state ----------
const state = {
  token: "",
  info: null,
  presets: {},
  configRaw: null,
  drafts: [],
  general: {},
  dirty: false,
  status: [],
  logsNext: 0,
  activeTab: "status",
  tokenVisible: false,
  collapsed: loadCollapsed(),
  profiles: [],
  story: { rows: [], timeoutSec: 120, jsonMode: true, builtIn: true },
};
const host = window.chrome && window.chrome.webview ? window.chrome.webview : null;

// Which provider cards are folded, by provider id. Kept in the browser only.
function loadCollapsed() {
  try {
    const saved = JSON.parse(localStorage.getItem("far.collapsedProviders") || "[]");
    return new Set(Array.isArray(saved) ? saved.filter(id => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed() {
  try {
    localStorage.setItem("far.collapsedProviders", JSON.stringify([...state.collapsed]));
  } catch {
    // Storage may be unavailable; folding still works for this page.
  }
}

// ---------- helpers ----------
const $ = id => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "value") node.value = value;
    else if (key === "checked") node.checked = Boolean(value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

let toastTimer;
function toast(message) {
  const box = $("toast");
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), 3200);
}

function reasonText(reason) {
  if (!reason) return "";
  if (REASONS[reason]) return REASONS[reason];
  if (reason.startsWith("http_5")) return `서버 오류 (${reason.slice(5)})`;
  if (reason.startsWith("empty_content")) return "빈 응답";
  return reason;
}

function formatWhen(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  const diff = date.getTime() - Date.now();
  const time = date.toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  if (diff <= 0) return time;
  const minutes = Math.round(diff / 60000);
  const relative = minutes < 1 ? "1분 이내" : minutes < 60 ? `${minutes}분 후` : `${Math.floor(minutes / 60)}시간 ${minutes % 60}분 후`;
  return `${time} (${relative})`;
}

function formatMs(ms) {
  if (!ms && ms !== 0) return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}초`;
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("ko-KR");
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} 복사됨`);
  } catch {
    toast("복사하지 못했습니다. 직접 선택해 복사하세요.");
  }
}

// ---------- API ----------
async function api(path, options = {}) {
  const init = { method: options.method || "GET", headers: { Authorization: `Bearer ${state.token}` } };
  if (options.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    setServerState("down");
    throw error;
  }
  if (response.status === 401) {
    setServerState("token");
    askToken();
    throw new Error("로컬 토큰이 맞지 않습니다");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { ok: response.ok, status: response.status, data };
}

function readToken() {
  const params = new URLSearchParams(location.hash.slice(1));
  const fromHash = params.get("token");
  if (fromHash) {
    sessionStorage.setItem("far-token", fromHash);
    history.replaceState(null, "", location.pathname + location.search);
  }
  return sessionStorage.getItem("far-token") || "";
}

function askToken() {
  const dialog = $("token-dialog");
  if (!dialog.open) dialog.showModal();
}

function setServerState(kind) {
  const pill = $("server-state");
  const port = state.info ? state.info.port : "";
  const map = {
    ok: ["pill pill-ok", `실행 중 · 포트 ${port}`],
    down: ["pill pill-bad", "연결 끊김"],
    token: ["pill pill-wait", "토큰 필요"],
  };
  const [className, text] = map[kind] || map.down;
  pill.className = className;
  pill.textContent = text;
}

// ---------- tabs ----------
function showTab(name) {
  state.activeTab = name;
  for (const button of document.querySelectorAll(".tabs button")) {
    button.setAttribute("aria-selected", String(button.dataset.tab === name));
  }
  for (const section of document.querySelectorAll(".tab")) section.hidden = section.id !== `tab-${name}`;
  $("provider-toolbar").hidden = name !== "providers";
  if (name === "logs") pollLogs();
  if (name === "status") refreshStatus();
}

// ---------- status ----------
function stateChip(provider) {
  const s = provider.state || {};
  if (!provider.enabled) return ["꺼짐", "pill pill-off"];
  if (BROKEN.has(s.reason)) return ["사용 불가", "pill pill-bad"];
  if (s.available) return [s.inFlight ? `처리 중 ${s.inFlight}` : "사용 가능", "pill pill-ok"];
  if (EXHAUSTED.has(s.reason)) return ["소진", "pill pill-bad"];
  return ["대기", "pill pill-wait"];
}

function meter(label, used, limit) {
  const full = limit && used >= limit;
  const width = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return el(
    "div",
    { class: full ? "meter full" : "meter" },
    `${label} ${formatNumber(used)}${limit ? ` / ${formatNumber(limit)}` : ""}`,
    limit ? el("div", { class: "bar" }, el("span", { style: undefined, "data-w": width })) : null,
  );
}

function renderStatus() {
  const list = $("status-list");
  list.replaceChildren();
  if (!state.status.length) {
    list.append(el("div", { class: "card empty" }, "제공자가 없습니다. ", el("a", { href: "#", onclick: event => { event.preventDefault(); showTab("providers"); } }, "제공자 설정"), "에서 추가하세요."));
    return;
  }
  state.status.forEach((provider, index) => {
    const s = provider.state || { day: {}, month: {} };
    const [chipText, chipClass] = stateChip(provider);
    const limits = provider.limits || {};
    const detail = el("div", { class: "status-detail" });
    const line = el("div", { class: "status-line" }, el("span", { class: chipClass, text: chipText }));
    if (s.reason) line.append(el("span", { text: reasonText(s.reason) }));
    if (s.until) line.append(el("span", { class: "muted", text: `해제 ${formatWhen(s.until)}` }));
    detail.append(line);
    detail.append(
      el(
        "div",
        { class: "meters" },
        meter("오늘 요청", s.day.requests, limits.rpd),
        meter("오늘 토큰", s.day.tokens, limits.tpd),
        limits.rpmonth ? meter("이번 달", s.month.requests, limits.rpmonth) : null,
      ),
    );
    if (s.lastOutcome) {
      detail.append(el("div", { class: "muted small", text: `마지막 결과: ${reasonText(s.lastOutcome)} · ${formatWhen(s.lastOutcomeAt)}` }));
    }
    const actions = el("div", { class: "actions" });
    if (s.reason && !["disabled_in_config", "missing_api_key"].includes(s.reason)) {
      actions.append(
        el("button", {
          type: "button",
          text: "쿨다운 해제",
          title: "대기·소진 표시를 지우고 바로 다시 시도하게 합니다. 실제 한도가 남지 않았으면 다시 막힙니다.",
          onclick: () => resetProvider(provider.id),
        }),
      );
    }
    list.append(
      el(
        "div",
        { class: "card status-row" },
        el("div", { class: "rank", text: String(index + 1) }),
        el("div", { class: "status-name" }, el("strong", { text: provider.id }), el("span", { class: "muted", text: `${PRESET_LABELS[provider.preset] || provider.preset} · ${provider.model}` })),
        detail,
        actions,
      ),
    );
  });
  // Bar widths are set through CSSOM because the CSP forbids inline style attributes.
  for (const bar of list.querySelectorAll("[data-w]")) bar.style.width = `${bar.dataset.w}%`;
}

async function refreshStatus() {
  try {
    const { ok, data } = await api("/v1/status");
    if (!ok) return;
    state.status = data.providers || [];
    setServerState("ok");
    $("status-updated").textContent = `갱신 ${new Date().toLocaleTimeString("ko-KR")}`;
    if (state.activeTab === "status") renderStatus();
    renderTestTargets();
  } catch {
    // setServerState already reflects the failure
  }
}

async function resetProvider(id) {
  const { ok } = await api(`/v1/admin/providers/${encodeURIComponent(id)}/reset`, { method: "POST" });
  toast(ok ? `${id} 쿨다운을 해제했습니다` : "해제하지 못했습니다");
  refreshStatus();
}

// ---------- provider editor ----------
function setDirty(value = true) {
  state.dirty = value;
  $("dirty-dot").hidden = !value;
  $("dirty-note").hidden = !value;
}

function setCollapsed(draft, collapsed) {
  draft._collapsed = collapsed;
  const id = draft._originalId || draft.id;
  if (!id) return;
  if (collapsed) state.collapsed.add(id);
  else state.collapsed.delete(id);
}

function setAllCollapsed(collapsed) {
  for (const draft of state.drafts) setCollapsed(draft, collapsed);
  saveCollapsed();
  renderEditor();
}

function draftFromRaw(raw) {
  const draft = structuredClone(raw);
  draft._originalId = typeof raw.id === "string" ? raw.id : undefined;
  draft._keyMode = raw.apiKeyEnv && !raw.hasApiKey ? "env" : "inline";
  draft._newKey = "";
  draft._clearKey = false;
  draft._collapsed = draft._originalId !== undefined && state.collapsed.has(draft._originalId);
  return draft;
}

function uniqueId(base) {
  const ids = new Set(state.drafts.map(draft => String(draft.id || "").toLowerCase()));
  if (!ids.has(base)) return base;
  for (let n = 2; ; n += 1) if (!ids.has(`${base}-${n}`)) return `${base}-${n}`;
}

function presetOf(draft) {
  return draft.preset || (draft.baseUrl ? "custom" : "custom");
}

function field(label, input, note) {
  return el("label", {}, label, input, note ? el("small", { text: note }) : null);
}

function textInput(draft, key, attrs = {}) {
  return el("input", {
    type: "text",
    value: draft[key] ?? "",
    ...attrs,
    oninput: event => {
      draft[key] = event.target.value;
      setDirty();
    },
  });
}

function numberInput(value, placeholder, onChange, attrs = {}) {
  return el("input", {
    type: "number",
    value: value ?? "",
    placeholder: placeholder ?? "",
    ...attrs,
    oninput: event => {
      onChange(event.target.value === "" ? undefined : Number(event.target.value));
      setDirty();
    },
  });
}

function renderEditor() {
  const editor = $("provider-editor");
  editor.replaceChildren();
  if (!state.drafts.length) {
    editor.append(el("div", { class: "card empty", text: "아직 제공자가 없습니다. 위에서 종류를 고르고 ‘제공자 추가’를 누르세요." }));
  }
  state.drafts.forEach((draft, index) => editor.append(providerCard(draft, index)));
}

function providerCard(draft, index) {
  const preset = presetOf(draft);
  const defaults = state.presets[preset] || { limits: {}, reset: "utc", concurrency: 2, baseUrl: "" };
  const card = el("div", { class: draft.enabled === false ? "card provider-card disabled" : "card provider-card" });
  card.classList.toggle("collapsed", Boolean(draft._collapsed));
  const foldButton = el("button", { type: "button", class: "fold" });
  const summary = el("span", { class: "summary" });
  const syncFold = () => {
    summary.textContent = draft.model || "모델 미지정";
    foldButton.textContent = draft._collapsed ? "▸" : "▾";
    foldButton.title = draft._collapsed ? "펼치기" : "접기";
    foldButton.setAttribute("aria-expanded", String(!draft._collapsed));
  };
  const toggleFold = () => {
    setCollapsed(draft, !draft._collapsed);
    saveCollapsed();
    card.classList.toggle("collapsed", draft._collapsed);
    syncFold();
  };
  foldButton.addEventListener("click", toggleFold);
  syncFold();
  const move = (delta) => {
    const target = index + delta;
    if (target < 0 || target >= state.drafts.length) return;
    [state.drafts[index], state.drafts[target]] = [state.drafts[target], state.drafts[index]];
    setDirty();
    renderEditor();
  };

  card.append(
    el(
      "div",
      { class: "provider-head" },
      foldButton,
      el("span", { class: "rank", text: String(index + 1) }),
      el("span", { class: "title", text: draft.id || "(이름 없음)", title: "눌러서 접기/펼치기", onclick: toggleFold }),
      el("span", { class: "badge", text: PRESET_LABELS[preset] || preset }),
      summary,
      el("span", { class: "grow" }),
      el(
        "label",
        { class: "check" },
        el("input", {
          type: "checkbox",
          checked: draft.enabled !== false,
          onchange: event => {
            draft.enabled = event.target.checked;
            setDirty();
            renderEditor();
          },
        }),
        "사용",
      ),
      el("button", { type: "button", text: "▲", title: "위로", disabled: index === 0, onclick: () => move(-1) }),
      el("button", { type: "button", text: "▼", title: "아래로", disabled: index === state.drafts.length - 1, onclick: () => move(1) }),
      el("button", {
        type: "button",
        text: "테스트",
        disabled: !draft._originalId,
        title: draft._originalId ? "저장된 설정으로 이 제공자에 테스트 요청" : "저장 후 테스트할 수 있습니다",
        onclick: () => {
          if (state.dirty) {
            toast("변경 사항을 먼저 저장하세요");
            return;
          }
          showTab("test");
          runTest(draft._originalId);
        },
      }),
      el("button", {
        type: "button",
        class: "danger",
        text: "삭제",
        onclick: () => {
          if (!confirm(`${draft.id || "이 제공자"}를 목록에서 지울까요? 저장해야 반영됩니다.`)) return;
          state.drafts.splice(index, 1);
          setDirty();
          renderEditor();
        },
      }),
    ),
  );

  const listId = `models-${index}`;
  const datalist = el("datalist", { id: listId }, (MODEL_HINTS[preset] || []).map(model => el("option", { value: model })));
  const grid = el("div", { class: "grid" });
  grid.append(
    field("이름 (id)", textInput(draft, "id", { placeholder: preset, maxlength: 64 }), "확장의 모델 칸에 넣으면 이 제공자만 씁니다"),
    field(
      "종류",
      el(
        "select",
        {
          onchange: event => {
            draft.preset = event.target.value;
            setDirty();
            renderEditor();
          },
        },
        Object.keys(PRESET_LABELS).map(key => el("option", { value: key, selected: key === preset, text: PRESET_LABELS[key] })),
      ),
    ),
    el(
      "label",
      { class: "wide" },
      "모델",
      el(
        "div",
        { class: "key-row" },
        el("button", {
          type: "button",
          text: "목록",
          disabled: !draft._originalId,
          title: "저장된 키로 제공자의 모델 목록을 불러옵니다",
          onclick: async () => {
            const { data } = await api(`/v1/admin/providers/${encodeURIComponent(draft._originalId)}/models`);
            if (!data || !data.ok) {
              toast(`모델 목록 실패: ${(data && data.message) || "알 수 없음"}`);
              return;
            }
            datalist.replaceChildren(...data.ids.map(model => el("option", { value: model })));
            toast(`모델 ${data.ids.length}개를 불러왔습니다. 입력란에서 고르세요.`);
          },
        }),
        textInput(draft, "model", { list: listId, placeholder: (MODEL_HINTS[preset] || [])[0] || "model-id" }),
      ),
      el("small", { text: "‘목록’은 저장된 키로 제공자의 모델 ID를 불러옵니다" }),
    ),
    datalist,
  );

  // API key
  const keyNote = draft.hasApiKey && !draft._clearKey ? "저장된 키가 있습니다. 바꿀 때만 입력하세요." : "";
  const keyBox = el("div", { class: "wide" });
  const modeButtons = el(
    "div",
    { class: "segmented" },
    el("button", { type: "button", text: "설정 파일에 저장", "aria-pressed": String(draft._keyMode === "inline"), onclick: () => { draft._keyMode = "inline"; setDirty(); renderEditor(); } }),
    el("button", { type: "button", text: "환경변수 사용", "aria-pressed": String(draft._keyMode === "env"), onclick: () => { draft._keyMode = "env"; setDirty(); renderEditor(); } }),
  );
  const keyLink = KEY_URLS[preset] ? el("a", { class: "key-link", href: KEY_URLS[preset], target: "_blank", rel: "noopener noreferrer", text: "키 발급 페이지" }) : null;
  if (draft._keyMode === "env") {
    keyBox.append(
      el("label", {}, el("span", {}, "API 키 ", keyLink), el("div", { class: "key-row" }, modeButtons, textInput(draft, "apiKeyEnv", { placeholder: KEY_ENV_HINTS[preset] || "MY_API_KEY" })),
        el("small", { text: "라우터를 실행한 프로세스의 환경변수를 읽습니다. setx로 바꾼 값은 라우터 재시작 후 적용됩니다." })),
    );
  } else {
    const keyInput = el("input", {
      type: "password",
      autocomplete: "off",
      value: draft._newKey,
      placeholder: draft.hasApiKey && !draft._clearKey ? "•••••••• (저장됨)" : "API 키 붙여 넣기",
      oninput: event => {
        draft._newKey = event.target.value.trim();
        setDirty();
      },
    });
    keyBox.append(
      el("label", {}, el("span", {}, "API 키 ", keyLink), el("div", { class: "key-row" }, modeButtons, keyInput),
        el("small", { text: keyNote || "설정 파일(%LOCALAPPDATA%)에 평문으로 저장됩니다. 화면에 다시 표시되지 않습니다." })),
    );
    if (draft.hasApiKey) {
      keyBox.append(
        el("label", { class: "check" }, el("input", { type: "checkbox", checked: draft._clearKey, onchange: event => { draft._clearKey = event.target.checked; setDirty(); renderEditor(); } }), "저장된 키 지우기"),
      );
    }
  }
  grid.append(keyBox);

  if (preset === "cloudflare") {
    grid.append(field("Cloudflare 계정 ID", textInput(draft, "accountId", { placeholder: "32자리 계정 ID" }), "대시보드 → Workers AI → REST API에서 확인"));
  }
  if (preset === "custom" || draft.baseUrl) {
    grid.append(field("Base URL", textInput(draft, "baseUrl", { placeholder: defaults.baseUrl || "https://example.com/v1" }), preset === "custom" ? "OpenAI 호환 주소. /chat/completions는 자동으로 붙습니다." : "비우면 기본 주소를 씁니다"));
  }

  // limits
  const limits = draft.limits && typeof draft.limits === "object" ? draft.limits : {};
  const limitGrid = el("div", { class: "limits" });
  for (const [key, label] of LIMIT_FIELDS) {
    const current = limits[key] === null ? 0 : limits[key];
    limitGrid.append(
      el(
        "label",
        {},
        label,
        numberInput(current, defaults.limits?.[key] !== undefined ? `기본 ${defaults.limits[key]}` : "제한 없음", value => {
          const next = { ...(draft.limits || {}) };
          if (value === undefined) delete next[key];
          else next[key] = value === 0 ? null : Math.max(1, Math.floor(value));
          draft.limits = next;
        }, { min: 0 }),
      ),
    );
  }
  grid.append(el("div", { class: "wide" }, el("label", {}, "한도 (비우면 기본값, 0이면 제한 없음)", limitGrid)));

  const advanced = el("details", { class: "advanced" }, el("summary", { text: "고급" }));
  const advancedGrid = el("div", { class: "grid" });
  advancedGrid.append(
    field(
      "일일 리셋 기준",
      el(
        "select",
        { onchange: event => { if (event.target.value) draft.reset = event.target.value; else delete draft.reset; setDirty(); } },
        el("option", { value: "", selected: !draft.reset, text: `기본 (${defaults.reset === "pacific" ? "태평양 자정" : "UTC 자정"})` }),
        el("option", { value: "utc", selected: draft.reset === "utc", text: "UTC 자정 (한국 09:00)" }),
        el("option", { value: "pacific", selected: draft.reset === "pacific", text: "미국 태평양 자정 (한국 16~17시)" }),
      ),
    ),
    field("동시 요청 수", numberInput(draft.concurrency, `기본 ${defaults.concurrency ?? 2}`, value => { if (value === undefined) delete draft.concurrency; else draft.concurrency = value; }, { min: 1, max: 16 })),
    field("응답 대기 (ms)", numberInput(draft.timeoutMs, "기본 60000", value => { if (value === undefined) delete draft.timeoutMs; else draft.timeoutMs = value; }, { min: 5000, max: 300000 })),
  );
  const extra = el("textarea", {
    rows: 2,
    placeholder: '예: {"reasoning_effort": "low"}',
    value: draft.extraBody && Object.keys(draft.extraBody).length ? JSON.stringify(draft.extraBody) : "",
    oninput: event => {
      const text = event.target.value.trim();
      if (!text) {
        delete draft.extraBody;
        event.target.classList.remove("invalid");
        draft._extraInvalid = false;
      } else {
        try {
          const parsed = JSON.parse(text);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
          draft.extraBody = parsed;
          draft._extraInvalid = false;
          event.target.classList.remove("invalid");
        } catch {
          draft._extraInvalid = true;
          event.target.classList.add("invalid");
        }
      }
      setDirty();
    },
  });
  advancedGrid.append(el("label", { class: "wide" }, "요청 본문에 추가 (JSON)", extra, el("small", { text: "제공자 전용 옵션. model, messages, stream은 넣을 수 없습니다." })));
  advanced.append(advancedGrid);

  card.append(el("div", { class: "provider-body" }, grid, advanced));
  return card;
}

function addProvider() {
  const preset = $("add-preset").value;
  const draft = draftFromRaw({ id: uniqueId(preset), preset, model: (MODEL_HINTS[preset] || [])[0] || "" });
  draft._originalId = undefined;
  draft._collapsed = false;
  if (KEY_ENV_HINTS[preset]) draft._keyMode = "inline";
  state.drafts.push(draft);
  setDirty();
  renderEditor();
  $("provider-editor").lastElementChild?.scrollIntoView({ behavior: "smooth", block: "center" });
}

function renderGeneral() {
  const raw = state.configRaw || {};
  $("g-port").value = raw.port ?? 48735;
  $("g-maxWaitMs").value = raw.maxWaitMs ?? "";
  $("g-requestDeadlineMs").value = raw.requestDeadlineMs ?? "";
  $("g-validateOutput").checked = raw.validateOutput !== false;
  $("g-spillOver").checked = raw.spillOver === true;
  $("g-allowedOrigins").value = Array.isArray(raw.allowedOrigins) ? raw.allowedOrigins.join("\n") : "";
}

function showMessages(kind, title, items = []) {
  const box = $("config-messages");
  box.replaceChildren();
  if (!title && !items.length) return;
  box.append(el("div", { class: `messages ${kind}` }, el("strong", { text: title }), items.length ? el("ul", {}, items.map(item => el("li", { text: item }))) : null));
}

async function loadConfig() {
  const { ok, data } = await api("/v1/admin/config");
  if (!ok) {
    showMessages("error", "설정을 읽지 못했습니다", [data?.error?.message || ""]);
    return;
  }
  state.presets = data.presets || {};
  state.configRaw = data.config || {};
  state.drafts = (Array.isArray(state.configRaw.providers) ? state.configRaw.providers : []).map(draftFromRaw);
  state.profiles = Array.isArray(data.profiles) ? data.profiles : [];
  loadStoryDraft();
  $("config-path").textContent = data.path;
  setDirty(false);
  renderEditor();
  renderGeneral();
  if (data.errors?.length) showMessages("error", "설정 파일에 오류가 있습니다", data.errors);
  else if (data.warnings?.length) showMessages("warn", "확인할 점", data.warnings);
  else showMessages();
}

function buildPayload() {
  const raw = structuredClone(state.configRaw || {});
  const numberOrDelete = (key, input) => {
    const value = $(input).value;
    if (value === "") delete raw[key];
    else raw[key] = Number(value);
  };
  raw.version = 1;
  numberOrDelete("port", "g-port");
  numberOrDelete("maxWaitMs", "g-maxWaitMs");
  numberOrDelete("requestDeadlineMs", "g-requestDeadlineMs");
  raw.validateOutput = $("g-validateOutput").checked;
  raw.spillOver = $("g-spillOver").checked;
  const origins = $("g-allowedOrigins").value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (origins.length) raw.allowedOrigins = origins;
  else delete raw.allowedOrigins;

  raw.providers = state.drafts.map(draft => {
    const out = {};
    for (const [key, value] of Object.entries(draft)) {
      if (key.startsWith("_") || key === "hasApiKey") continue;
      if (value === "" || value === undefined) continue;
      out[key] = value;
    }
    if (out.limits && Object.keys(out.limits).length === 0) delete out.limits;
    if (out.enabled !== false) delete out.enabled;
    if (draft._keyMode === "env") {
      delete out.apiKey;
    } else {
      delete out.apiKeyEnv;
      delete out.apiKey;
      if (draft._newKey) out.apiKey = draft._newKey;
      else if (draft.hasApiKey && !draft._clearKey && draft._originalId) out.keepApiKeyOf = draft._originalId;
    }
    return out;
  });
  return raw;
}

async function saveConfig() {
  if (state.drafts.some(draft => draft._extraInvalid)) {
    showMessages("error", "‘요청 본문에 추가’ JSON이 올바르지 않습니다");
    $("config-messages").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const button = $("save-config");
  button.disabled = true;
  try {
    const { ok, data } = await api("/v1/admin/config", { method: "PUT", body: { config: buildPayload() } });
    if (!ok) {
      showMessages("error", "저장하지 않았습니다. 아래를 고쳐 주세요.", data?.errors || [data?.error?.message || "알 수 없는 오류"]);
      $("config-messages").scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    await loadConfig();
    const notes = [...(data.warnings || [])];
    if (data.restartRequired) notes.unshift(host ? "포트 변경은 ‘라우터 재시작’ 후 적용됩니다." : "포트 변경은 라우터를 다시 시작해야 적용됩니다.");
    showMessages(notes.length ? "warn" : "ok", "저장하고 바로 적용했습니다", notes);
    toast("저장됨");
    refreshStatus();
  } finally {
    button.disabled = false;
  }
}

// ---------- test ----------
let lastTargets = null;
function renderTestTargets() {
  const select = $("test-target");
  const current = select.value;
  const ids = state.status.filter(provider => provider.enabled).map(provider => provider.id);
  // Rebuilding the options closes an open dropdown, so only do it when the list changed.
  if (lastTargets === ids.join("\n")) return;
  lastTargets = ids.join("\n");
  const options = [el("option", { value: "auto", text: "auto (순서대로 전환)" }), ...ids.map(id => el("option", { value: id, text: id }))];
  select.replaceChildren(...options);
  if ([...select.options].some(option => option.value === current)) select.value = current;
}

function renderResult(result, target) {
  const box = el("div", { class: "card" });
  const head = el("div", { class: "result-head" });
  if (result.ok) {
    head.append(el("span", { class: "pill pill-ok", text: "성공" }), el("strong", { text: result.provider }), el("span", { class: "muted", text: `${result.model} · ${formatMs(result.ms)}` }));
    if (result.usage?.total_tokens) head.append(el("span", { class: "muted", text: `토큰 ${result.usage.total_tokens}` }));
    box.append(head, el("pre", { class: "result-text", text: result.content }));
  } else {
    head.append(el("span", { class: "pill pill-bad", text: `실패 ${result.status || ""}` }), el("strong", { text: target }), el("span", { class: "muted", text: formatMs(result.ms) }));
    box.append(head, el("div", { text: result.message || result.error?.message || "알 수 없는 오류" }));
    if (result.retryAfterMs) box.append(el("div", { class: "muted small", text: `다음 시도 가능: ${Math.ceil(result.retryAfterMs / 1000)}초 후` }));
  }
  if (result.attempts?.length) {
    box.append(
      el(
        "div",
        { class: "attempts" },
        el("span", { class: "muted", text: "시도:" }),
        result.attempts.map(attempt =>
          el("span", {
            class: attempt.result === "ok" ? "attempt ok" : "attempt fail",
            text: `${attempt.provider} ${attempt.result === "ok" ? "ok" : reasonText(attempt.result.replace(/^request:/, ""))}${attempt.status ? ` (${attempt.status})` : ""} ${attempt.ms}ms`,
          }),
        ),
      ),
    );
  }
  const results = $("test-results");
  results.prepend(box);
  while (results.children.length > 12) results.lastElementChild.remove();
}

async function runTest(targetOverride) {
  const target = targetOverride || $("test-target").value || "auto";
  const button = $("run-test");
  button.disabled = true;
  try {
    const { data } = await api("/v1/admin/test", { method: "POST", body: { target, text: $("test-text").value, to: $("test-lang").value } });
    renderResult(data || { ok: false, message: "응답 없음" }, target);
  } catch (error) {
    renderResult({ ok: false, message: error.message }, target);
  } finally {
    button.disabled = false;
    refreshStatus();
  }
}

async function runAll() {
  const ids = state.status.filter(provider => provider.enabled).map(provider => provider.id);
  if (!ids.length) {
    toast("테스트할 제공자가 없습니다");
    return;
  }
  if (!confirm(`제공자 ${ids.length}곳에 각각 1회씩 요청합니다. 진행할까요?`)) return;
  const button = $("run-all");
  button.disabled = true;
  try {
    for (const id of ids) await runTest(id);
  } finally {
    button.disabled = false;
  }
}

// ---------- connect ----------
function storyEndpoint() {
  return state.info ? state.info.endpoint.replace(/\/chat\/completions$/, "") : "";
}

// The effective "story" profile (built-in default when the file has none) as editable rows: listed providers in
// order and switched on, then the remaining providers switched off.
function loadStoryDraft() {
  const story = state.profiles.find(profile => profile.id === "story");
  const providers = Array.isArray(state.configRaw?.providers) ? state.configRaw.providers.filter(item => item && typeof item.id === "string") : [];
  const listed = story ? story.providers : [];
  const rows = listed.map(id => ({ id, on: true, model: story.models?.[id] || "" }));
  for (const provider of providers) if (!listed.includes(provider.id)) rows.push({ id: provider.id, on: false, model: "" });
  state.story = { rows: rows.filter(row => providers.some(item => item.id === row.id)), timeoutSec: Math.round((story?.timeoutMs ?? 120_000) / 1_000), jsonMode: story ? story.jsonMode !== false : true, builtIn: story ? story.builtIn : true };
  renderStory();
}

function renderStory() {
  const providers = Array.isArray(state.configRaw?.providers) ? state.configRaw.providers : [];
  const box = $("story-providers");
  const rows = state.story.rows;
  box.replaceChildren(
    ...rows.map((row, index) => {
      const provider = providers.find(item => item.id === row.id) || {};
      const listId = `story-models-${index}`;
      const move = (delta) => {
        const target = index + delta;
        if (target < 0 || target >= rows.length) return;
        [rows[index], rows[target]] = [rows[target], rows[index]];
        renderStory();
      };
      return el(
        "div",
        { class: `story-row${row.on ? "" : " off"}` },
        el("input", { type: "checkbox", checked: row.on, "aria-label": `${row.id} 사용`, onchange: event => { row.on = event.target.checked; renderStory(); } }),
        el("div", { class: "name" }, row.id, el("small", { text: `${PRESET_LABELS[provider.preset] || provider.preset || ""} · ${provider.model || ""}` })),
        el("input", { value: row.model, placeholder: provider.model || "제공자 모델", list: listId, "aria-label": `${row.id} story 모델`, oninput: event => { row.model = event.target.value.trim(); } }),
        el("datalist", { id: listId }, (MODEL_HINTS[provider.preset] || []).map(model => el("option", { value: model }))),
        el("div", { class: "move" },
          el("button", { type: "button", class: "small-btn", text: "▲", "aria-label": "위로", disabled: index === 0, onclick: () => move(-1) }),
          el("button", { type: "button", class: "small-btn", text: "▼", "aria-label": "아래로", disabled: index === rows.length - 1, onclick: () => move(1) })),
      );
    }),
  );
  $("story-timeout").value = String(state.story.timeoutSec);
  $("story-json").checked = state.story.jsonMode;
  $("story-state").textContent = state.story.builtIn ? "기본값 사용 중" : "직접 설정함";
}

async function saveStory(reset = false) {
  if (state.dirty && !confirm("제공자 설정에 저장하지 않은 변경이 있습니다. 함께 저장할까요?")) return;
  const timeoutSec = Number($("story-timeout").value);
  if (!reset && !(Number.isInteger(timeoutSec) && timeoutSec >= 5 && timeoutSec <= 300)) {
    toast("시도당 대기는 5~300초 정수로 넣어 주세요");
    return;
  }
  const on = state.story.rows.filter(row => row.on);
  if (!reset && !on.length) {
    toast("제공자를 하나 이상 골라 주세요");
    return;
  }
  const payload = buildPayload();
  const others = (Array.isArray(payload.profiles) ? payload.profiles : []).filter(profile => !profile || profile.id !== "story");
  if (!reset) {
    const models = {};
    for (const row of on) if (row.model) models[row.id] = row.model;
    others.push({ id: "story", label: "World Story Studio", providers: on.map(row => row.id), models, timeoutMs: timeoutSec * 1_000, requestDeadlineMs: 300_000, jsonMode: $("story-json").checked });
  }
  if (others.length) payload.profiles = others;
  else delete payload.profiles;
  const buttons = [$("story-save"), $("story-reset")];
  for (const button of buttons) button.disabled = true;
  try {
    const { ok, data } = await api("/v1/admin/config", { method: "PUT", body: { config: payload } });
    if (!ok) {
      toast("저장하지 않았습니다: " + ((data?.errors || [data?.error?.message || "알 수 없는 오류"]).join(", ")));
      return;
    }
    await loadConfig();
    toast(reset ? "story 프로필을 기본값으로 되돌렸습니다" : "story 프로필을 저장하고 바로 적용했습니다");
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

function renderConnect() {
  $("story-endpoint").textContent = storyEndpoint();
  $("endpoint").textContent = state.info ? state.info.endpoint : "";
  $("token-view").textContent = state.tokenVisible ? state.token : "••••••••••••••••";
  $("toggle-token").textContent = state.tokenVisible ? "숨기기" : "보기";
}

// ---------- logs ----------
const LOG_SKIP = new Set(["ts", "level", "event"]);
function logRow(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    entry = { level: "info", event: "", message: line };
  }
  const date = entry.ts ? new Date(entry.ts) : null;
  const time = date ? [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, "0")).join(":") : "";
  const parts = [];
  for (const [key, value] of Object.entries(entry)) {
    if (LOG_SKIP.has(key) || value === undefined) continue;
    parts.push(`${key}=${typeof value === "object" ? JSON.stringify(value) : value}`);
  }
  return el(
    "div",
    { class: `log-row ${entry.level || "info"}` },
    el("span", { class: "muted", text: time }),
    el("span", { class: "lv", text: (entry.level || "").toUpperCase() }),
    el("span", { class: "ev", text: entry.event || "" }),
    el("span", { class: "msg", text: parts.join("  ") }),
  );
}

let logTimer;
async function pollLogs() {
  clearTimeout(logTimer);
  if (state.activeTab !== "logs") return;
  try {
    const { ok, data } = await api(`/v1/admin/logs?after=${state.logsNext}`);
    if (ok && data) {
      const view = $("log-view");
      for (const entry of data.lines) view.append(logRow(entry.line));
      while (view.children.length > 800) view.firstElementChild.remove();
      state.logsNext = data.next;
      if ($("log-follow").checked && data.lines.length) view.scrollTop = view.scrollHeight;
    }
  } catch {
    // shown in the header pill
  }
  logTimer = setTimeout(pollLogs, 2000);
}

// ---------- boot ----------
async function loadInfo() {
  const { ok, data } = await api("/v1/admin/info");
  if (!ok) return;
  state.info = data;
  $("version").textContent = `v${data.version} · Node ${data.node}`;
  setServerState("ok");
  renderConnect();
}

async function boot() {
  state.token = readToken();
  if (!state.token) {
    setServerState("token");
    askToken();
    return;
  }
  try {
    await loadInfo();
    await Promise.all([loadConfig(), refreshStatus()]);
  } catch {
    // header pill shows the problem; polling keeps retrying
  }
}

function wire() {
  for (const button of document.querySelectorAll(".tabs button")) button.addEventListener("click", () => showTab(button.dataset.tab));
  $("add-preset").replaceChildren(...Object.keys(PRESET_LABELS).map(key => el("option", { value: key, text: PRESET_LABELS[key] })));
  $("add-provider").addEventListener("click", addProvider);
  $("save-config").addEventListener("click", saveConfig);
  $("collapse-all").addEventListener("click", () => setAllCollapsed(true));
  $("expand-all").addEventListener("click", () => setAllCollapsed(false));
  $("reload-config").addEventListener("click", () => {
    if (state.dirty && !confirm("저장하지 않은 변경을 버릴까요?")) return;
    loadConfig();
  });
  for (const id of ["g-port", "g-maxWaitMs", "g-requestDeadlineMs", "g-validateOutput", "g-spillOver", "g-allowedOrigins"]) {
    $(id).addEventListener("input", () => setDirty());
    $(id).addEventListener("change", () => setDirty());
  }
  $("run-test").addEventListener("click", () => runTest());
  $("run-all").addEventListener("click", runAll);
  $("copy-endpoint").addEventListener("click", () => copyText(state.info ? state.info.endpoint : "", "API URL"));
  $("copy-token").addEventListener("click", () => copyText(state.token, "API Key"));
  $("copy-story-endpoint").addEventListener("click", () => copyText(storyEndpoint(), "API 주소"));
  $("copy-story-token").addEventListener("click", () => copyText(state.token, "API 키"));
  $("story-save").addEventListener("click", () => saveStory(false));
  $("story-reset").addEventListener("click", () => saveStory(true));
  $("story-timeout").addEventListener("input", event => { state.story.timeoutSec = Number(event.target.value); });
  $("story-json").addEventListener("change", event => { state.story.jsonMode = event.target.checked; });
  $("toggle-token").addEventListener("click", () => {
    state.tokenVisible = !state.tokenVisible;
    renderConnect();
  });
  $("log-warn-only").addEventListener("change", event => $("log-view").classList.toggle("warn-only", event.target.checked));
  $("log-clear").addEventListener("click", () => $("log-view").replaceChildren());
  $("token-form").addEventListener("submit", () => {
    const value = $("token-input").value.trim();
    if (value) {
      state.token = value;
      sessionStorage.setItem("far-token", value);
      boot();
    }
  });
  if (host) {
    $("host-actions").hidden = false;
    $("restart-router").addEventListener("click", () => {
      if (state.dirty && !confirm("저장하지 않은 변경이 있습니다. 그래도 재시작할까요?")) return;
      host.postMessage({ type: "restart-router" });
    });
    $("open-folder").addEventListener("click", () => host.postMessage({ type: "open-config-folder" }));
  }
  window.addEventListener("beforeunload", event => {
    if (state.dirty) event.preventDefault();
  });
  setInterval(() => {
    if (!state.token) return;
    if (!state.info) loadInfo().catch(() => undefined);
    refreshStatus();
  }, 3000);
}

wire();
boot();
