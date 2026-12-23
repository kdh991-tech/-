import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getDatabase,
  ref,
  get,
  push,
  set,
  update,
  remove,
  onValue,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

let currentRoomKey = null;
let unsubs = [];
let cachedMemos = [];
let editingMemoId = null;
let replyingMemoId = null;
let cachedImages = [];
/** 이미지 탭을 처음 열었을 때만 images 노드를 내려받는다 (초기 로딩 지연 방지) */
let imagesLoaded = false;
let imagesLoading = false;
let cachedDrafts = [];
let cachedSurveys = [];
let cachedBlogs = [];
let cachedChannels = [];
let cachedRevenues = [];
let cachedFiles = [];
let editingChannelId = null;
let editingRevenueId = null;

/** 공유 메모 자동 삭제 기준: 30일 */
const MEMO_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * 자동 삭제 기능 도입 시각 — 이 시각 이전에 등록된 메모는 자동 삭제 대상에서 제외한다.
 * (기능을 처음 켜는 순간 기존 기록이 한꺼번에 지워지는 것을 막기 위함)
 */
const AUTO_PURGE_STARTED_AT = Date.parse("2026-12-01T00:00:00+09:00");
let purgeChecked = false;
/** 자료실 파일 1개 최대 용량: 3MB */
const FILE_LIMIT_BYTES = 3 * 1024 * 1024;

const $ = (id) => document.getElementById(id);

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function deriveRoomKey(pin) {
  const raw = new TextEncoder().encode(`pickle-office-kdh:${pin.trim()}`);
  const hashBuf = await crypto.subtle.digest("SHA-256", raw);
  const hashArr = Array.from(new Uint8Array(hashBuf));
  return hashArr
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

/** http/https만 허용 — javascript: 같은 위험한 링크 차단 */
function safeHref(url) {
  const u = String(url || "").trim();
  if (!u) return "";
  try {
    const parsed = new URL(u);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
  } catch (err) {
    return "";
  }
  return "";
}

/** 비DB가 비었을 때 채널 탭에 깔리는 기본 채널 (개인정보 미포함) */
const DEFAULT_CHANNELS = [
  {
    key: "ch-naver-blog",
    sortOrder: 1,
    platform: "네이버 블로그",
    name: "검정하늘",
    url: "https://blog.naver.com/991kdh",
    status: "운영중",
    memo: "준최5 · 임시저장 후 대표님 발행 (하루 1편) · 애드포스트 검수 확인(12/04)",
  },
  {
    key: "ch-tistory",
    sortOrder: 2,
    platform: "티스토리",
    name: "도형 여행 노트",
    url: "https://doh9101.tistory.com",
    status: "운영중",
    memo: "국내·해외 여행 · 임시저장 후 예약발행 · 애드센스 준비(12/05 체크)",
  },
  {
    key: "ch-blogger",
    sortOrder: 3,
    platform: "구글 블로거",
    name: "Circle Travel Diary",
    url: "https://doh9101.blogspot.com",
    status: "운영중",
    memo: "영문 해외 타깃 · 구글 서치콘솔/빙 웹마스터 등록 완료 · 일일 예약발행",
  },
  {
    key: "ch-telegram",
    sortOrder: 4,
    platform: "텔레그램",
    name: "매일 1분 무인증 설문 모음",
    url: "https://t.me/daily_pick12",
    status: "운영중",
    memo: "무인증 설문 · 0원 구매평 체험단 큐레이션 및 스타일씨 유입",
  },
  {
    key: "ch-x",
    sortOrder: 5,
    platform: "X",
    name: "@daram_do9",
    url: "https://x.com/daram_do9",
    status: "운영중",
    memo: "140자 홍보 트윗 (링크는 답글 배치)",
  },
];

function formatTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

async function tryUnlock(pin) {
  $("pin-error").classList.add("hidden");
  try {
    const key = await deriveRoomKey(pin);
    // 실제 접근 권한 확인 (Rules에서 일치하는 roomKey만 읽기 허용)
    await get(ref(db, `office/${key}/meta`));
    currentRoomKey = key;
    sessionStorage.setItem("pickle_office_pin", pin);
    $("lock-screen").classList.add("hidden");
    $("app-screen").classList.remove("hidden");
    startSync();
    // 잠금 전에 보던 탭이 이미지 탭이면 다시 그때 불러온다
    const activeTab = document.querySelector(".tab.active");
    if (activeTab && activeTab.dataset.tab === "images") ensureImagesLoaded();
  } catch (err) {
    console.error(err);
    sessionStorage.removeItem("pickle_office_pin");
    $("pin-error").classList.remove("hidden");
  }
}

function lockApp() {
  unsubs.forEach((fn) => fn());
  unsubs = [];
  currentRoomKey = null;
  imagesLoaded = false;
  imagesLoading = false;
  imagesLoadPromise = null;
  cachedImages = [];
  sessionStorage.removeItem("pickle_office_pin");
  $("pin-input").value = "";
  $("app-screen").classList.add("hidden");
  $("lock-screen").classList.remove("hidden");
}

function roomRef(subPath) {
  return ref(db, `office/${currentRoomKey}/${subPath}`);
}

function startSync() {
  unsubs.forEach((fn) => fn());
  unsubs = [];
  $("sync-status").textContent = "실시간 연결됨";

  // API 가이드 URL 세팅
  const baseUrl = `${firebaseConfig.databaseURL}/office/${currentRoomKey}`;
  $("api-base-url").textContent = baseUrl;
  $("api-get-example").textContent = `GET ${baseUrl}.json`;
  $("api-post-example").textContent =
    `POST ${baseUrl}/memos.json  {"author":"키루루","tag":"보고","text":"작업 완료","done":false}`;
  $("api-images-example").textContent =
    `GET ${baseUrl}/images.json  (각 항목의 dataUrl을 base64 디코딩하여 파일 저장)`;
  $("api-drafts-example").textContent =
    `POST ${baseUrl}/drafts.json  {"author":"구구","platform":"티스토리","title":"제목","filename":"post.md","content":"본문...","status":"검수대기"}`;
  $("api-channels-example").textContent =
    `GET ${baseUrl}/channels.json  |  POST ${baseUrl}/channels.json  {"platform":"텔레그램","name":"채널명","url":"https://t.me/...","status":"운영중","memo":"메모"}`;
  const revExample = $("api-revenues-example");
  if (revExample)
    revExample.textContent =
      `GET ${baseUrl}/revenues.json  |  POST ${baseUrl}/revenues.json  |  PATCH ${baseUrl}/revenues/<ID>.json  {"netAmount":500,"status":"현금화완료","memo":"조정"}`;
  const filesExample = $("api-files-example");
  if (filesExample)
    filesExample.textContent =
      `GET ${baseUrl}/files.json  |  POST ${baseUrl}/files.json  {"title":"버티컬매체 조사","filename":"vertical.xlsx","author":"피구","sizeKB":120,"uploadedAt":1764450000000,"dataUrl":"data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,..."}`;
  const savedExample = $("api-saved-example");
  if (savedExample)
    savedExample.textContent = `PATCH ${baseUrl}/memos/<메모ID>.json  {"saved":true}  (보관 해제는 false)`;

  // 1. 메모 실시간 구독
  unsubs.push(
    onValue(roomRef("memos"), (snap) => {
      const val = snap.val() || {};
      cachedMemos = Object.entries(val)
        .map(([id, item]) => ({ id, ...item }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      renderMemos();
      // 30일 지난 메모(⭐ 저장된 메모 제외) 자동 정리
      purgeOldMemos(cachedMemos);
    })
  );

  // 1-2. 이미지 — 여기서 구독하지 않는다. images 노드가 55MB라 초기 진입이 느려지므로
  //      '이미지' 탭을 처음 눌렀을 때 ensureImagesLoaded()가 구독을 시작한다.

  // 1-3. 초안·파일 실시간 구독
  unsubs.push(
    onValue(roomRef("drafts"), (snap) => {
      const val = snap.val() || {};
      cachedDrafts = Object.entries(val)
        .map(([id, item]) => ({ id, ...item }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      renderDrafts();
      renderImages();
    })
  );

  // 1-3-2. 자료실 파일 실시간 구독
  unsubs.push(
    onValue(roomRef("files"), (snap) => {
      const val = snap.val() || {};
      cachedFiles = Object.entries(val)
        .map(([id, item]) => ({ id, ...item }))
        .sort((a, b) => (b.uploadedAt || b.createdAt || 0) - (a.uploadedAt || a.createdAt || 0));
      renderFiles();
    })
  );

  // 2. 설문 실시간 구독
  unsubs.push(
    onValue(roomRef("surveys"), (snap) => {
      const val = snap.val() || {};
      const extractNum = (item) => {
        if (typeof item.num === "number") return item.num;
        const m = String(item.no || item.title || "").match(/#?(\d+)/);
        return m ? Number(m[1]) : 0;
      };
      cachedSurveys = Object.entries(val)
        .map(([id, item]) => ({ id, ...item }))
        .sort((a, b) => (extractNum(b) - extractNum(a)) || ((b.createdAt || 0) - (a.createdAt || 0)));
      renderSurveys();
    })
  );

  // 3. 블로그 실시간 구독
  unsubs.push(
    onValue(roomRef("blogs"), (snap) => {
      const val = snap.val() || {};
      cachedBlogs = Object.entries(val)
        .map(([id, item]) => ({ id, ...item }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      renderBlogs();
    })
  );

  // 4. 운영 채널 실시간 구독
  unsubs.push(
    onValue(roomRef("channels"), (snap) => {
      const val = snap.val() || {};
      cachedChannels = Object.entries(val)
        .map(([id, item]) => ({ id, ...item }))
        .sort(
          (a, b) =>
            (a.sortOrder || 999) - (b.sortOrder || 999) ||
            (a.createdAt || 0) - (b.createdAt || 0)
        );
      renderChannels();
    })
  );

  seedChannelsIfEmpty();

  // 5. 수익 집계 실시간 구독
  unsubs.push(
    onValue(roomRef("revenues"), (snap) => {
      const val = snap.val() || {};
      cachedRevenues = Object.entries(val)
        .map(([id, item]) => ({ id, ...item }))
        .sort((a, b) => {
          const da = String(a.date || "");
          const db = String(b.date || "");
          if (da !== db) return db.localeCompare(da);
          return (b.createdAt || 0) - (a.createdAt || 0);
        });
      renderRevenues();
    })
  );

  seedRevenuesIfEmpty();
}

const DEFAULT_REVENUES = [
  {
    key: "rev-170-tongyeong",
    date: "2026-12-04",
    category: "설문 당첨",
    title: "#170 통영시(보건소) 주민 건강요구도 조사",
    faceAmount: 5000,
    netAmount: 4747,
    owner: "비글",
    status: "현금화완료",
    memo: "신세계 상품권 5,000원 → 팔라고 현금화 실수령 4,747원",
  },
];

async function seedRevenuesIfEmpty() {
  try {
    const seededSnap = await get(roomRef("meta/revenuesSeeded"));
    if (seededSnap.exists()) return;
    const revSnap = await get(roomRef("revenues"));
    const existing = revSnap.val() || {};
    if (Object.keys(existing).length) {
      await set(roomRef("meta/revenuesSeeded"), Date.now());
      return;
    }
    const now = Date.now();
    const payload = {};
    DEFAULT_REVENUES.forEach((r, i) => {
      payload[r.key] = {
        date: r.date,
        category: r.category,
        title: r.title,
        faceAmount: r.faceAmount,
        netAmount: r.netAmount,
        owner: r.owner,
        status: r.status,
        memo: r.memo,
        createdAt: now + i,
      };
    });
    await update(roomRef("revenues"), payload);
    await set(roomRef("meta/revenuesSeeded"), now);
  } catch (err) {
    console.error("revenue seed failed", err);
  }
}

/**
 * channels.json이 비었을 때만 기본 채널 5개를 1회 넣는다.
 * 한 번 넣으면 meta/channelsSeeded 표시를 남겨, 이후 사용자가 지운 채널을 되살리지 않는다.
 */
async function seedChannelsIfEmpty() {
  try {
    const seededSnap = await get(roomRef("meta/channelsSeeded"));
    if (seededSnap.exists()) return;
    const chSnap = await get(roomRef("channels"));
    const existing = chSnap.val() || {};
    if (Object.keys(existing).length) {
      await set(roomRef("meta/channelsSeeded"), Date.now());
      return;
    }
    const now = Date.now();
    const payload = {};
    DEFAULT_CHANNELS.forEach((ch, i) => {
      payload[ch.key] = {
        sortOrder: ch.sortOrder,
        platform: ch.platform,
        name: ch.name,
        url: ch.url,
        status: ch.status,
        memo: ch.memo,
        createdAt: now + i,
      };
    });
    await update(roomRef("channels"), payload);
    await set(roomRef("meta/channelsSeeded"), now);
  } catch (err) {
    console.error("channel seed failed", err);
  }
}

function memoCardHtml(m) {
      const isEditing = editingMemoId === m.id;
      const isReplying = replyingMemoId === m.id;
      const saved = m.saved === true;
      const replies = Object.entries(m.replies || {})
        .map(([rid, r]) => ({ rid, ...r }))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return `
    <div class="item-card ${m.done ? "is-done" : ""} ${saved ? "is-saved" : ""}">
      <div class="item-head">
        <div>
          <span class="pill ${m.tag === "지시" ? "orange" : m.tag === "보고" ? "green" : "blue"}">${escapeHtml(m.tag || "전달")}</span>
          ${saved ? `<span class="pill gold">⭐ 보관</span>` : ""}
          <strong>${escapeHtml(m.author || "비서")}</strong>
        </div>
        <span class="muted">${formatTime(m.createdAt)}${m.updatedAt ? " (수정됨)" : ""}</span>
      </div>
      ${
        isEditing
          ? `
        <div class="memo-edit-box">
          <select data-edit-tag>
            ${["전달", "지시", "보고", "아이디어"]
              .map((tag) => `<option value="${tag}" ${m.tag === tag ? "selected" : ""}>${tag}</option>`)
              .join("")}
          </select>
          <textarea data-edit-text rows="3">${escapeHtml(m.text)}</textarea>
          <div class="memo-edit-actions">
            <button type="button" class="btn-small" data-memo-cancel="${m.id}">취소</button>
            <button type="button" class="btn-primary" style="padding:5px 12px;font-size:12px;" data-memo-save="${m.id}">저장</button>
          </div>
        </div>`
          : `
        <div class="item-body">${escapeHtml(m.text)}</div>
        <div class="item-foot">
          <span></span>
          <div class="item-actions">
            <button class="btn-small btn-star ${saved ? "is-saved" : ""}" data-memo-save-toggle="${m.id}" title="중요 메모는 30일 자동 삭제에서 제외됩니다">
              ${saved ? "⭐ 저장됨" : "⭐ 저장"}
            </button>
            <button class="btn-small" data-reply-open="${m.id}">💬 답글${replies.length ? ` (${replies.length})` : ""}</button>
            <button class="btn-small" data-memo-edit="${m.id}">✏️ 수정</button>
            <button class="btn-small" data-memo-toggle="${m.id}" data-done="${Boolean(m.done)}">
              ${m.done ? "↩️ 다시 열기" : "✔️ 확인 완료"}
            </button>
            <button class="btn-small btn-danger" data-memo-del="${m.id}">삭제</button>
          </div>
        </div>`
      }
      ${
        replies.length
          ? `<div class="memo-replies">
              ${replies
                .map(
                  (r) => `
                <div class="reply-item">
                  <div class="reply-head">
                    <span><strong>${escapeHtml(r.author || "비서")}</strong> <span class="muted">${formatTime(r.createdAt)}</span></span>
                    <button type="button" class="reply-del-btn" data-reply-del="${m.id}/${r.rid}" title="답글 삭제">✕</button>
                  </div>
                  <div class="reply-text">${escapeHtml(r.text || r.content || r.body || "")}</div>
                </div>`
                )
                .join("")}
            </div>`
          : ""
      }
      ${
        isReplying
          ? `<div class="reply-form-box">
              <div class="reply-form-row">
                <select data-reply-author>
                  <option value="도형님" selected>👤 도형님</option>
                  <option value="비글">🐶 비글 (실장)</option>
                  <option value="몰랑이">🫧 몰랑이 (차장)</option>
                  <option value="피구">📱 피구 (대리)</option>
                  <option value="키루루">🔑 키루루 (사원)</option>
                  <option value="쿠링">🔔 쿠링 (사원)</option>
                  <option value="구구">🕊️ 구구 (사원)</option>
                  <option value="꼬붕">🐣 꼬붕 (인턴)</option>
                  <option value="둥둥">🐥 둥둥 (인턴)</option>
                </select>
                <input data-reply-text type="text" placeholder="답글을 입력하세요..." />
              </div>
              <div class="memo-edit-actions">
                <button type="button" class="btn-small" data-reply-cancel="${m.id}">취소</button>
                <button type="button" class="btn-primary" style="padding:5px 12px;font-size:12px;" data-reply-save="${m.id}">답글 등록</button>
              </div>
            </div>`
          : ""
      }
    </div>`;
}

function renderMemoList(el, list, emptyMsg) {
  if (!el) return;
  if (!list.length) {
    el.innerHTML = `<div class="card muted">${emptyMsg}</div>`;
    return;
  }
  el.innerHTML = list.map((m) => memoCardHtml(m)).join("");
}

function renderMemos() {
  renderMemoList($("memo-list"), cachedMemos, "아직 등록된 메모가 없어요. 첫 메모를 남겨보세요!");
  const savedEl = $("saved-memo-list");
  if (!savedEl) return;
  const q = ($("saved-search").value || "").trim().toLowerCase();
  const savedList = cachedMemos
    .filter((m) => m.saved === true)
    .filter((m) =>
      !q
        ? true
        : [m.author, m.text, m.tag]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(q))
    );
  renderMemoList(
    savedEl,
    savedList,
    "아직 ⭐ 저장한 메모가 없어요. 공유 메모에서 중요한 메모의 ⭐ 저장을 눌러 보관하세요."
  );
}

/** 30일 지난 메모 자동 삭제 — saved === true 인 메모는 절대 삭제하지 않는다 */
async function purgeOldMemos(list) {
  if (purgeChecked) return;
  purgeChecked = true;
  const now = Date.now();
  const targets = list.filter((m) => {
    const createdAt = Number(m.createdAt || 0);
    if (m.saved === true) return false;
    // 기능 도입 이전에 쌓인 기존 기록은 자동 삭제 대상에서 제외 (오래된 연도 오기입 데이터 보호)
    if (!createdAt || createdAt < AUTO_PURGE_STARTED_AT) return false;
    return now - createdAt > MEMO_TTL_MS;
  });
  if (!targets.length) return;
  let removed = 0;
  for (const m of targets) {
    try {
      await remove(roomRef(`memos/${m.id}`));
      removed += 1;
    } catch (err) {
      console.error("memo auto purge failed", m.id, err);
    }
  }
  const note = $("memo-purge-note");
  if (note && removed) {
    note.textContent = `🗑️ 30일 지난 메모 ${removed}건을 자동 정리했습니다. (⭐ 저장한 메모는 보관 유지)`;
  }
}

function renderImageCard(img) {
  const orderBadge =
    typeof img.order === "number"
      ? `<span class="order-badge">${img.order === 0 ? "대표 썸네일" : `${img.order}번`}</span>`
      : "";
  return `
    <div class="image-card">
      <div class="image-thumb-wrap" data-image-open="${img.id}" title="클릭하여 원본 보기">
        <img class="image-thumb" src="${img.dataUrl}" loading="lazy" decoding="async" alt="${escapeHtml(img.caption || img.filename || "공유 이미지")}" />
      </div>
      <div class="image-info">
        <div class="image-caption">${orderBadge}${escapeHtml(img.caption || img.filename || "제목 없음")}</div>
        <div class="image-meta">
          ${escapeHtml(img.author || "도형님")} · ${formatTime(img.createdAt)}
          ${img.width && img.height ? ` · ${img.width}×${img.height}` : ""}
          ${img.sizeKB ? ` · ${img.sizeKB}KB` : ""}
        </div>
        <div class="image-actions">
          <a class="btn-small btn-download" href="${img.dataUrl}" download="${escapeHtml(img.filename || `image_${img.id}.jpg`)}">⬇️ 다운로드</a>
          <button type="button" class="btn-small btn-danger" data-image-del="${img.id}">삭제</button>
        </div>
      </div>
    </div>`;
}

/** 이미지 로딩 대기용 (초안 카드의 이미지 ZIP 버튼이 로딩 완료를 기다릴 수 있게) */
let imagesLoadPromise = null;

/**
 * '이미지' 탭 첫 진입 시 images 노드를 한 번만 구독한다.
 * 초기 로딩에서는 호출하지 않으므로 메모·초안 탭은 images 없이 바로 뜬다.
 * 반환값: 로딩 완료 여부(boolean)로 resolve되는 Promise
 */
function ensureImagesLoaded() {
  if (imagesLoaded) return Promise.resolve(true);
  if (imagesLoadPromise) return imagesLoadPromise;
  imagesLoading = true;
  renderImages();
  imagesLoadPromise = new Promise((resolve) => {
    unsubs.push(
      onValue(
        roomRef("images"),
        (snap) => {
          const val = snap.val() || {};
          cachedImages = Object.entries(val)
            .map(([id, item]) => ({ id, ...item }))
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          imagesLoaded = true;
          imagesLoading = false;
          renderImages();
          resolve(true);
        },
        (err) => {
          console.error("images load failed", err);
          imagesLoading = false;
          imagesLoadPromise = null;
          const el = $("image-list");
          if (el) {
            el.innerHTML = `<div class="card muted">이미지를 불러오지 못했습니다. 탭을 다시 눌러 주세요.</div>`;
          }
          resolve(false);
        }
      )
    );
  });
  return imagesLoadPromise;
}

function renderImages() {
  const el = $("image-list");
  if (!imagesLoaded) {
    el.innerHTML = imagesLoading
      ? `<div class="card muted">⏳ 이미지 불러오는 중... (사진이 많아 잠시 걸릴 수 있어요)</div>`
      : `<div class="card muted">🖼️ '이미지' 탭을 열면 사진을 불러옵니다.</div>`;
    return;
  }
  if (!cachedImages.length) {
    el.innerHTML = `<div class="card muted">아직 올라온 이미지가 없어요. 사진을 올려 비서들과 공유해 보세요!</div>`;
    return;
  }

  const folders = new Map();
  const misc = [];
  cachedImages.forEach((img) => {
    const f = (img.folder || "").trim();
    if (!f) {
      misc.push(img);
      return;
    }
    if (!folders.has(f)) folders.set(f, []);
    folders.get(f).push(img);
  });

  const parts = [];
  if (folders.size) {
    const folderEntries = Array.from(folders.entries()).sort((a, b) => {
      const aMax = Math.max(...a[1].map((x) => x.createdAt || 0));
      const bMax = Math.max(...b[1].map((x) => x.createdAt || 0));
      return bMax - aMax;
    });

    folderEntries.forEach(([folderName, imgs]) => {
      imgs.sort((a, b) => {
        const ao = typeof a.order === "number" ? a.order : 9999;
        const bo = typeof b.order === "number" ? b.order : 9999;
        if (ao !== bo) return ao - bo;
        return (a.createdAt || 0) - (b.createdAt || 0);
      });

      const draftId = imgs.find((x) => x.draftId)?.draftId;
      const draft = draftId ? cachedDrafts.find((d) => d.id === draftId) : null;
      const statusBadge = draft
        ? `<span class="pill ${draftPillColor(draft.status)}">${escapeHtml(draft.status || "검수대기")}</span>`
        : "";
      const copyBtn = draft
        ? `<button type="button" class="btn-small" data-folder-copy="${draft.id}">📋 본문 복사</button><button type="button" class="btn-small" data-folder-rich-copy="${draft.id}">✨ 서식 복사</button>`
        : "";
      const zipBtn = `<button type="button" class="btn-small" data-folder-zip="${encodeURIComponent(folderName)}">📦 순서대로 ZIP</button>`;

      parts.push(`
        <details class="card folder-card">
          <summary class="folder-summary">
            <span class="folder-title">📁 ${escapeHtml(folderName)} <span class="muted">(${imgs.length}장)</span> ${statusBadge}</span>
            <span class="folder-actions">${zipBtn}${copyBtn}</span>
          </summary>
          <div class="image-grid" style="margin-top:12px;">
            ${imgs.map(renderImageCard).join("")}
          </div>
        </details>`);
    });
  }

  if (misc.length) {
    parts.push(`
      <details class="card folder-card"${folders.size === 0 ? " open" : ""}>
        <summary class="folder-summary">
          <span class="folder-title">🖼️ 기타 · 공용 이미지 <span class="muted">(${misc.length}장)</span></span>
        </summary>
        <div class="image-grid" style="margin-top:12px;">
          ${misc.map(renderImageCard).join("")}
        </div>
      </details>`);
  }

  el.innerHTML = parts.join("");
}

function compressImageToDataUrl(file, maxSide = 1280, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          if (width >= height) {
            height = Math.round((height * maxSide) / width);
            width = maxSide;
          } else {
            width = Math.round((width * maxSide) / height);
            height = maxSide;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        const sizeKB = Math.round((dataUrl.length * 3) / 4 / 1024);
        const baseName = file.name.replace(/\.[^.]+$/, "");
        resolve({
          dataUrl,
          width,
          height,
          sizeKB,
          filename: `${baseName}.jpg`,
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function draftPillColor(status) {
  if (status === "반영완료" || status === "발행완료") return "green";
  if (status === "검수완료" || status === "예약발행완료") return "blue";
  if (status === "검수대기" || status === "임시저장완료") return "orange";
  if (status === "수정필요") return "red";
  return "";
}

function normDraftPlatform(p) {
  const s = String(p || "").trim().toLowerCase();
  if (s === "naver" || s === "네이버블로그" || s === "네이버 블로그" || s === "네이버") return "네이버";
  if (s === "tistory" || s === "티스토리") return "티스토리";
  if (s === "blogger" || s === "구글블로거" || s === "구글 블로거") return "구글블로거";
  return p || "기타";
}

function renderDrafts() {
  const q = $("draft-search").value.trim().toLowerCase();
  const pf = $("draft-platform-filter").value;
  const sf = $("draft-status-filter").value;
  const filtered = cachedDrafts.filter((d) => {
    if (pf !== "ALL" && normDraftPlatform(d.platform) !== pf) return false;
    if (sf !== "ALL" && d.status !== sf) return false;
    if (!q) return true;
    return [d.title, d.author, d.filename, d.keywords, d.content]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });

  const el = $("draft-list");
  if (!filtered.length) {
    el.innerHTML = `<div class="card muted">등록된 초안이나 파일이 없습니다.</div>`;
    return;
  }

  el.innerHTML = filtered
    .map((d) => {
      const hasContent = Boolean(d.content);
      const hasFile = Boolean(d.content || d.dataUrl);
      const lineCount = hasContent ? d.content.split(/\r?\n/).length : 0;
      const charCount = hasContent ? d.content.length : 0;
      return `
    <div class="item-card">
      <div class="item-head">
        <div class="item-title">
          <span class="pill">${escapeHtml(d.platform || "기타")}</span>
          ${escapeHtml(d.title || d.filename || "제목 없음")}
        </div>
        <span class="pill ${draftPillColor(d.status)}">${escapeHtml(d.status || "검수대기")}</span>
      </div>
      <div class="item-meta">
        <span>${escapeHtml(d.author || "비서")} · ${formatTime(d.createdAt)}</span>
        ${d.filename ? `<span class="draft-file-badge">📄 ${escapeHtml(d.filename)}${d.sizeKB ? ` (${d.sizeKB}KB)` : ""}</span>` : ""}
      </div>
      ${d.keywords ? `<div class="item-body muted">🏷️ ${escapeHtml(d.keywords)}</div>` : ""}
      ${
        hasContent
          ? `<details class="draft-preview">
              <summary>본문 미리보기 (${charCount.toLocaleString()}자 · ${lineCount}줄)</summary>
              <div class="rich-preview" style="background:#fff;color:#111;padding:12px;border-radius:8px;margin-bottom:8px;overflow-x:auto;">${markdownToRichHtml(d.content)}</div>
              <details>
                <summary class="muted" style="font-size:12px;cursor:pointer;">마크다운 원문 보기</summary>
                <pre>${escapeHtml(d.content)}</pre>
              </details>
            </details>`
          : ""
      }
      <div class="item-foot">
        <div class="item-actions">
          ${hasContent ? `<button type="button" class="btn-small" data-draft-copy="${d.id}">📋 원문 복사</button>` : ""}
          ${hasContent ? `<button type="button" class="btn-small" data-draft-rich-copy="${d.id}">✨ 서식 복사</button>` : ""}
          ${hasFile ? `<button type="button" class="btn-small" data-draft-download="${d.id}">⬇️ 다운로드</button>` : ""}
          <button type="button" class="btn-small" data-draft-zip="${d.id}">📦 이미지 ZIP</button>
        </div>
        <div class="item-actions">
          <select class="status-select" data-draft-status="${d.id}">
            ${(() => {
              const baseOpts = ["검수대기", "수정필요", "검수완료", "임시저장완료", "예약발행완료", "발행완료", "반영완료"];
              if (d.status && !baseOpts.includes(d.status)) baseOpts.push(d.status);
              return baseOpts
                .map((opt) => `<option value="${escapeHtml(opt)}" ${d.status === opt ? "selected" : ""}>${escapeHtml(opt)}</option>`)
                .join("");
            })()}
          </select>
          <button type="button" class="btn-small btn-danger" data-draft-del="${d.id}">삭제</button>
        </div>
      </div>
    </div>`;
    })
    .join("");
}

function renderFiles() {
  const fileStats = $("file-stats");
  if (fileStats) {
    const totalKB = cachedFiles.reduce((sum, f) => sum + (Number(f.sizeKB) || 0), 0);
    fileStats.innerHTML = `
    <div class="stat-box"><div class="stat-num">${cachedFiles.length}</div><div class="stat-label">자료 수</div></div>
    <div class="stat-box"><div class="stat-num">${totalKB.toLocaleString()}</div><div class="stat-label">용량(KB)</div></div>
  `;
  }

  const el = $("file-list");
  if (!el) return;
  const q = ($("file-search").value || "").trim().toLowerCase();
  const filtered = cachedFiles.filter((f) => {
    if (!q) return true;
    return [f.title, f.filename, f.author]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });

  if (!filtered.length) {
    el.innerHTML = `<div class="card muted">자료실이 비었습니다. 엑셀·CSV·PDF 파일을 올려 비서들과 공유해 보세요.</div>`;
    return;
  }

  el.innerHTML = filtered
    .map(
      (f) => `
    <div class="item-card file-card">
      <div class="item-head">
        <div class="item-title">
          <span class="pill">${escapeHtml(fileExtLabel(f.filename))}</span>
          ${escapeHtml(f.title || f.filename || "제목 없음")}
        </div>
        <span class="muted">${formatTime(f.uploadedAt || f.createdAt)}</span>
      </div>
      <div class="item-meta">
        <span class="draft-file-badge">📄 ${escapeHtml(f.filename || "file")}${f.sizeKB ? ` (${f.sizeKB}KB)` : ""}</span>
        <span>· 올린 사람 ${escapeHtml(f.author || "비서")}</span>
      </div>
      <div class="item-foot">
        <div class="item-actions">
          ${
            safeDataUrl(f.dataUrl)
              ? `<a class="btn-small btn-download" href="${safeDataUrl(f.dataUrl)}" download="${escapeHtml(f.filename || `file_${f.id}`)}"">⬇️ 다운로드</a>`
              : `<span class="muted">파일 데이터 없음</span>`
          }
        </div>
        <div class="item-actions">
          <button type="button" class="btn-small btn-danger" data-file-del="${f.id}">삭제</button>
        </div>
      </div>
    </div>`
    )
    .join("");
}

function fileExtLabel(filename) {
  const m = String(filename || "").match(/\.([a-z0-9]+)$/i);
  return m ? m[1].toUpperCase() : "FILE";
}

function safeDataUrl(url) {
  const u = String(url || "");
  return /^data:[a-z0-9.+/-]+;base64,/i.test(u) || /^data:text\//i.test(u) ? u : "";
}

function isTextDraftFile(file) {
  const name = (file.name || "").toLowerCase();
  if (/\.(md|txt|html|htm|csv|json|xml|yaml|yml|log)$/.test(name)) return true;
  return (file.type || "").startsWith("text/");
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

function surveyPillColor(status) {
  if (status === "당첨") return "green";
  if (status === "진행중") return "blue";
  if (status === "발표대기" || status === "응모완료" || status === "제출완료") return "orange";
  if (status === "미당첨" || status === "마감" || status === "종료") return "red";
  return "";
}

function normSurveyStatus(status) {
  if (status === "응모완료" || status === "제출완료") return "발표대기";
  if (status === "종료") return "마감";
  return status || "발표대기";
}

function renderSurveys() {
  const counts = {
    전체: cachedSurveys.length,
    발표대기: cachedSurveys.filter((s) => normSurveyStatus(s.status) === "발표대기").length,
    당첨: cachedSurveys.filter((s) => normSurveyStatus(s.status) === "당첨").length,
    종료: cachedSurveys.filter((s) => {
      const st = normSurveyStatus(s.status);
      return st === "미당첨" || st === "마감";
    }).length,
  };
  $("survey-stats").innerHTML = `
    <div class="stat-box"><div class="stat-num">${counts.전체}</div><div class="stat-label">총 응모</div></div>
    <div class="stat-box"><div class="stat-num">${counts.발표대기}</div><div class="stat-label">발표대기</div></div>
    <div class="stat-box"><div class="stat-num">${counts.당첨}</div><div class="stat-label">당첨 🎉</div></div>
    <div class="stat-box"><div class="stat-num">${counts.종료}</div><div class="stat-label">마감/미당첨</div></div>
  `;

  const q = $("survey-search").value.trim().toLowerCase();
  const f = $("survey-filter").value;
  const filtered = cachedSurveys.filter((s) => {
    const st = normSurveyStatus(s.status);
    if (f !== "ALL" && st !== f && s.status !== f) return false;
    if (!q) return true;
    return [s.no, s.num ? "#" + s.num : "", s.org, s.title, s.prize, s.reward, s.note, s.owner]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });

  const el = $("survey-list");
  if (!filtered.length) {
    el.innerHTML = `<div class="card muted">표시할 설문 항목이 없습니다.</div>`;
    return;
  }
  el.innerHTML = filtered
    .map(
      (s) => `
    <div class="item-card">
      <div class="item-head">
        <div class="item-title">${s.no || s.num ? `<span class="muted">${escapeHtml(s.no || ("#" + s.num))}</span> ` : ""}${escapeHtml(s.org ? s.org + " · " + (s.title || "") : (s.title || ""))}</div>
        <span class="pill ${surveyPillColor(s.status)}">${escapeHtml(s.status || "진행중")}</span>
      </div>
      <div class="item-meta">
        ${s.prize || s.reward ? `<span>🎁 ${escapeHtml(s.prize || s.reward)}</span>` : ""}
        ${s.deadline ? `<span>· 마감 ${escapeHtml(s.deadline)}</span>` : ""}
        ${s.announce ? `<span>· 발표 ${escapeHtml(s.announce)}</span>` : ""}
        ${s.owner ? `<span>· 담당 ${escapeHtml(s.owner)}</span>` : ""}
      </div>
      ${s.note ? `<div class="item-body muted">${escapeHtml(s.note)}</div>` : ""}
      <div class="item-foot">
        <div>${s.url ? `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">링크 열기 ↗</a>` : ""}</div>
        <div class="item-actions">
          <select class="status-select" data-survey-status="${s.id}">
            ${["발표대기", "당첨", "미당첨", "마감"]
              .map((opt) => `<option value="${opt}" ${normSurveyStatus(s.status) === opt ? "selected" : ""}>${opt}</option>`)
              .join("")}
          </select>
          <button class="btn-small btn-danger" data-survey-del="${s.id}">삭제</button>
        </div>
      </div>
    </div>`
    )
    .join("");
}

function blogPillColor(status) {
  if (status === "발행완료") return "green";
  if (status === "예약발행") return "blue";
  if (status === "임시저장") return "orange";
  return "";
}

function renderBlogs() {
  const counts = {
    초안: cachedBlogs.filter((b) => b.status === "초안").length,
    임시저장: cachedBlogs.filter((b) => b.status === "임시저장").length,
    예약발행: cachedBlogs.filter((b) => b.status === "예약발행").length,
    발행완료: cachedBlogs.filter((b) => b.status === "발행완료").length,
  };
  $("blog-stats").innerHTML = `
    <div class="stat-box"><div class="stat-num">${counts.초안}</div><div class="stat-label">초안</div></div>
    <div class="stat-box"><div class="stat-num">${counts.임시저장}</div><div class="stat-label">임시저장</div></div>
    <div class="stat-box"><div class="stat-num">${counts.예약발행}</div><div class="stat-label">예약발행</div></div>
    <div class="stat-box"><div class="stat-num">${counts.발행완료}</div><div class="stat-label">발행완료</div></div>
  `;

  const pf = $("blog-platform-filter").value;
  const sf = $("blog-status-filter").value;
  const filtered = cachedBlogs.filter((b) => {
    if (pf !== "ALL" && b.platform !== pf) return false;
    if (sf !== "ALL" && b.status !== sf) return false;
    return true;
  });

  const el = $("blog-list");
  if (!filtered.length) {
    el.innerHTML = `<div class="card muted">등록된 블로그 글이 없습니다.</div>`;
    return;
  }
  el.innerHTML = filtered
    .map(
      (b) => `
    <div class="item-card">
      <div class="item-head">
        <div class="item-title">
          <span class="pill">${escapeHtml(b.platform)}</span>
          ${escapeHtml(b.title)}
        </div>
        <span class="pill ${blogPillColor(b.status)}">${escapeHtml(b.status)}</span>
      </div>
      <div class="item-meta">
        ${b.date ? `<span>📅 ${escapeHtml(b.date)}</span>` : ""}
        ${b.owner ? `<span>· 작성 ${escapeHtml(b.owner)}</span>` : ""}
      </div>
      ${b.keywords ? `<div class="item-body muted">🏷️ ${escapeHtml(b.keywords)}</div>` : ""}
      <div class="item-foot">
        <div>${b.url ? `<a href="${escapeHtml(b.url)}" target="_blank" rel="noopener">글 보기 ↗</a>` : ""}</div>
        <div class="item-actions">
          <select class="status-select" data-blog-status="${b.id}">
            ${["초안", "임시저장", "예약발행", "발행완료"]
              .map((opt) => `<option value="${opt}" ${b.status === opt ? "selected" : ""}>${opt}</option>`)
              .join("")}
          </select>
          <button class="btn-small btn-danger" data-blog-del="${b.id}">삭제</button>
        </div>
      </div>
    </div>`
    )
    .join("");
}

function channelPillColor(status) {
  if (status === "운영중") return "green";
  if (status === "준비중") return "orange";
  if (status === "중단") return "red";
  return "blue";
}

const CHANNEL_STATUSES = ["운영중", "준비중", "휴면", "중단"];

function renderChannels() {
  const counts = {
    운영중: cachedChannels.filter((c) => c.status === "운영중").length,
    준비중: cachedChannels.filter((c) => c.status === "준비중").length,
    휴면: cachedChannels.filter((c) => c.status === "휴면" || c.status === "중단").length,
  };
  $("channel-stats").innerHTML = `
    <div class="stat-box"><div class="stat-num">${counts.운영중}</div><div class="stat-label">운영중</div></div>
    <div class="stat-box"><div class="stat-num">${counts.준비중}</div><div class="stat-label">준비중</div></div>
    <div class="stat-box"><div class="stat-num">${counts.휴면}</div><div class="stat-label">휴면·중단</div></div>
    <div class="stat-box"><div class="stat-num">${cachedChannels.length}</div><div class="stat-label">전체</div></div>
  `;

  const q = $("channel-search").value.trim().toLowerCase();
  const sf = $("channel-status-filter").value;
  const filtered = cachedChannels.filter((c) => {
    if (sf !== "ALL") {
      if (sf === "휴면" ? !(c.status === "휴면" || c.status === "중단") : c.status !== sf) return false;
    }
    if (!q) return true;
    return [c.name, c.platform, c.url, c.memo, c.status]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });

  const el = $("channel-list");
  if (!filtered.length) {
    el.innerHTML = `<div class="card muted">등록된 운영 채널이 없습니다. 위에서 채널을 추가해 보세요.</div>`;
    return;
  }

  el.innerHTML = filtered
    .map((c) => {
      const isEditing = editingChannelId === c.id;
      const href = safeHref(c.url);
      return `
    <div class="item-card channel-card">
      <div class="item-head">
        <div class="item-title">
          <span class="pill">${escapeHtml(c.platform || "기타")}</span>
          ${escapeHtml(c.name || "이름 없음")}
        </div>
        <span class="pill ${channelPillColor(c.status)}">${escapeHtml(c.status || "운영중")}</span>
      </div>
      ${
        isEditing
          ? `
        <div class="channel-edit-box">
          <div class="form-row">
            <input id="channel-edit-platform-${c.id}" type="text" value="${escapeHtml(c.platform || "")}" placeholder="플랫폼" />
            <select id="channel-edit-status-${c.id}">
              ${CHANNEL_STATUSES.map(
                (opt) => `<option value="${opt}" ${c.status === opt ? "selected" : ""}>${opt}</option>`
              ).join("")}
            </select>
          </div>
          <input id="channel-edit-name-${c.id}" type="text" value="${escapeHtml(c.name || "")}" placeholder="채널명" />
          <input id="channel-edit-url-${c.id}" type="url" value="${escapeHtml(c.url || "")}" placeholder="링크 (https://...)" />
          <input id="channel-edit-memo-${c.id}" type="text" value="${escapeHtml(c.memo || "")}" placeholder="메모 (운영 방식·특이사항)" />
          <div class="memo-edit-actions">
            <button type="button" class="btn-small" data-channel-cancel="${c.id}">취소</button>
            <button type="button" class="btn-primary" style="padding:5px 12px;font-size:12px;" data-channel-save="${c.id}">저장</button>
          </div>
        </div>`
          : `
        <div class="item-meta channel-meta">
          ${
            href
              ? `<a class="channel-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(c.url)} ↗</a>`
              : `<span class="muted">${c.url ? escapeHtml(c.url) + " (링크 형식 확인 필요)" : "링크 없음"}</span>`
          }
        </div>
        ${c.memo ? `<div class="item-body muted">${escapeHtml(c.memo)}</div>` : ""}
        <div class="item-foot">
          <div>${
            href
              ? `<a class="btn-small btn-channel-open" href="${escapeHtml(href)}" target="_blank" rel="noopener">채널 열기 ↗</a>`
              : ""
          }</div>
          <div class="item-actions">
            <select class="status-select" data-channel-status="${c.id}">
              ${CHANNEL_STATUSES.map(
                (opt) => `<option value="${opt}" ${c.status === opt ? "selected" : ""}>${opt}</option>`
              ).join("")}
            </select>
            <button type="button" class="btn-small" data-channel-edit="${c.id}">✏️ 수정</button>
            <button type="button" class="btn-small btn-danger" data-channel-del="${c.id}">삭제</button>
          </div>
        </div>`
      }
    </div>`;
    })
    .join("");
}

function revenuePillColor(status) {
  if (status === "현금화완료") return "green";
  if (status === "보유중") return "blue";
  return "orange";
}

const REVENUE_CATEGORIES = ["설문 당첨", "스타일씨 캐시", "블로그·애드센스", "기타"];
const REVENUE_STATUSES = ["현금화완료", "보유중", "정산대기"];
const REVENUE_OWNERS = ["비글", "몰랑이", "피구", "구구", "둥둥", "키루루", "쿠링", "꼬붕", "도형님"];

function formatWon(n) {
  const num = Number(n) || 0;
  return `${num.toLocaleString("ko-KR")}원`;
}

function renderRevenues() {
  const now = new Date();
  const curMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

  const getNet = (r) => {
    const net = Number(r.netAmount);
    if (!Number.isNaN(net) && r.netAmount !== "" && r.netAmount !== undefined && r.netAmount !== null) {
      return net;
    }
    return Number(r.faceAmount) || 0;
  };

  let totalNet = 0;
  let cashedNet = 0;
  let holdingVal = 0;
  let monthNet = 0;

  cachedRevenues.forEach((r) => {
    const v = getNet(r);
    totalNet += v;
    if (r.status === "현금화완료") cashedNet += v;
    else holdingVal += v;
    if (String(r.date || "").startsWith(curMonth)) monthNet += v;
  });

  $("revenue-stats").innerHTML = `
    <div class="stat-box"><div class="stat-num">${formatWon(totalNet)}</div><div class="stat-label">총 누적 수익 (${cachedRevenues.length}건)</div></div>
    <div class="stat-box"><div class="stat-num">${formatWon(cashedNet)}</div><div class="stat-label">현금화 실수령</div></div>
    <div class="stat-box"><div class="stat-num">${formatWon(holdingVal)}</div><div class="stat-label">보유중·대기</div></div>
    <div class="stat-box"><div class="stat-num">${formatWon(monthNet)}</div><div class="stat-label">${curMonth} 이번 달</div></div>
  `;

  const dateInput = $("revenue-date");
  if (dateInput && !dateInput.value) {
    dateInput.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }

  const q = $("revenue-search").value.trim().toLowerCase();
  const cf = $("revenue-category-filter").value;
  const sf = $("revenue-status-filter").value;

  const filtered = cachedRevenues.filter((r) => {
    if (cf !== "ALL" && r.category !== cf) return false;
    if (sf !== "ALL" && r.status !== sf) return false;
    if (!q) return true;
    return [r.title, r.category, r.owner, r.memo, r.date, r.status]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });

  const el = $("revenue-list");
  if (!filtered.length) {
    el.innerHTML = `<div class="card muted">등록된 수익 내역이 없습니다.</div>`;
    return;
  }

  el.innerHTML = filtered
    .map((r) => {
      const isEditing = editingRevenueId === r.id;
      const face = Number(r.faceAmount) || 0;
      const net = getNet(r);
      const unitLabel = r.category === "스타일씨 캐시" ? "C" : "원";
      return `
    <div class="item-card">
      <div class="item-head">
        <div class="item-title">
          <span class="pill">${escapeHtml(r.category || "기타")}</span>
          ${escapeHtml(r.title || "제목 없음")}
        </div>
        <span class="pill ${revenuePillColor(r.status)}">${escapeHtml(r.status || "현금화완료")}</span>
      </div>
      ${
        isEditing
          ? `
        <div class="channel-edit-box">
          <div class="form-row">
            <input id="rev-edit-date-${r.id}" type="date" value="${escapeHtml(r.date || "")}" />
            <select id="rev-edit-category-${r.id}">
              ${REVENUE_CATEGORIES.map((opt) => `<option value="${opt}" ${r.category === opt ? "selected" : ""}>${opt}</option>`).join("")}
            </select>
            <select id="rev-edit-status-${r.id}">
              ${REVENUE_STATUSES.map((opt) => `<option value="${opt}" ${r.status === opt ? "selected" : ""}>${opt}</option>`).join("")}
            </select>
          </div>
          <input id="rev-edit-title-${r.id}" type="text" value="${escapeHtml(r.title || "")}" placeholder="항목명" />
          <div class="form-row">
            <input id="rev-edit-face-${r.id}" type="number" min="0" step="1" value="${face}" placeholder="액면가/캐시" />
            <input id="rev-edit-net-${r.id}" type="number" min="0" step="1" value="${net}" placeholder="실수령액" />
            <select id="rev-edit-owner-${r.id}">
              ${REVENUE_OWNERS.map((opt) => `<option value="${opt}" ${r.owner === opt ? "selected" : ""}>${opt}</option>`).join("")}
            </select>
          </div>
          <input id="rev-edit-memo-${r.id}" type="text" value="${escapeHtml(r.memo || "")}" placeholder="메모" />
          <div class="memo-edit-actions">
            <button type="button" class="btn-small" data-rev-cancel="${r.id}">취소</button>
            <button type="button" class="btn-primary" style="padding:5px 12px;font-size:12px;" data-rev-save="${r.id}">저장</button>
          </div>
        </div>`
          : `
        <div class="item-meta">
          <span>💰 <strong>${net.toLocaleString("ko-KR")}원</strong>${face && face !== net ? ` (액면 ${face.toLocaleString("ko-KR")}${unitLabel})` : unitLabel === "C" ? ` (${face.toLocaleString("ko-KR")}C)` : ""}</span>
          ${r.date ? `<span>· 📅 ${escapeHtml(r.date)}</span>` : ""}
          ${r.owner ? `<span>· 담당 ${escapeHtml(r.owner)}</span>` : ""}
        </div>
        ${r.memo ? `<div class="item-body muted">${escapeHtml(r.memo)}</div>` : ""}
        <div class="item-foot">
          <span></span>
          <div class="item-actions">
            <select class="status-select" data-rev-status="${r.id}">
              ${REVENUE_STATUSES.map((opt) => `<option value="${opt}" ${r.status === opt ? "selected" : ""}>${opt}</option>`).join("")}
            </select>
            <button type="button" class="btn-small" data-rev-edit="${r.id}">✏️ 수정</button>
            <button type="button" class="btn-small btn-danger" data-rev-del="${r.id}">삭제</button>
          </div>
        </div>`
      }
    </div>`;
    })
    .join("");
}

// Event Listeners
$("pin-form").addEventListener("submit", (e) => {
  e.preventDefault();
  tryUnlock($("pin-input").value);
});

$("lock-btn").addEventListener("click", lockApp);

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    $(`tab-${btn.dataset.tab}`).classList.add("active");
    // 이미지 탭은 처음 열 때 데이터를 내려받는다 (초기 로딩 절감)
    if (btn.dataset.tab === "images") ensureImagesLoaded();
  });
});

$("memo-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("memo-text").value.trim();
  if (!text) return;
  await push(roomRef("memos"), {
    author: $("memo-author").value,
    tag: $("memo-tag").value,
    text,
    done: false,
    saved: false,
    createdAt: Date.now(),
  });
  $("memo-text").value = "";
});

$("image-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const files = Array.from($("image-file").files || []);
  if (!files.length) return;
  ensureImagesLoaded();
  const author = $("image-author").value;
  const folder = ($("image-folder") ? $("image-folder").value : "").trim();
  const caption = $("image-caption").value.trim();
  const statusEl = $("image-upload-status");
  const btn = $("image-submit-btn");

  btn.disabled = true;
  try {
    for (let i = 0; i < files.length; i++) {
      statusEl.textContent = `업로드 중... (${i + 1}/${files.length})`;
      const converted = await compressImageToDataUrl(files[i]);
      const payload = {
        author,
        caption: files.length > 1 && caption ? `${caption} (${i + 1}/${files.length})` : caption,
        filename: converted.filename,
        width: converted.width,
        height: converted.height,
        sizeKB: converted.sizeKB,
        dataUrl: converted.dataUrl,
        createdAt: Date.now(),
      };
      if (folder) {
        payload.folder = folder;
        payload.order = i + 1;
      }
      await push(roomRef("images"), payload);
    }
    $("image-file").value = "";
    if ($("image-folder")) $("image-folder").value = "";
    $("image-caption").value = "";
    statusEl.textContent = `${files.length}장 업로드 완료!`;
    setTimeout(() => {
      statusEl.textContent = "";
    }, 2500);
  } catch (err) {
    console.error(err);
    statusEl.textContent = "이미지 업로드에 실패했습니다.";
  } finally {
    btn.disabled = false;
  }
});

$("draft-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("draft-title").value.trim();
  const textInput = $("draft-content").value.trim();
  const file = ($("draft-file").files || [])[0];
  const statusEl = $("draft-upload-status");
  const btn = $("draft-submit-btn");

  if (!title) return;
  if (!file && !textInput) {
    statusEl.textContent = "파일을 첨부하거나 초안 본문을 입력해 주세요.";
    return;
  }

  btn.disabled = true;
  statusEl.textContent = "등록 중...";
  try {
    let filename = "";
    let mimeType = "text/markdown";
    let sizeKB = 0;
    let content = textInput;
    let dataUrl = "";

    if (file) {
      if (file.size > 3 * 1024 * 1024) {
        statusEl.textContent = "파일 크기는 3MB 이하만 올릴 수 있어요.";
        btn.disabled = false;
        return;
      }
      filename = file.name;
      mimeType = file.type || "application/octet-stream";
      sizeKB = Math.max(1, Math.round(file.size / 1024));
      if (isTextDraftFile(file)) {
        const fileText = await file.text();
        content = textInput ? `${textInput}\n\n${fileText}` : fileText;
      } else {
        dataUrl = await readFileAsDataUrl(file);
      }
    } else {
      const safeTitle = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 40) || "draft";
      filename = `${safeTitle}.md`;
      sizeKB = Math.max(1, Math.round(new Blob([content]).size / 1024));
    }

    await push(roomRef("drafts"), {
      author: $("draft-author").value,
      platform: $("draft-platform").value,
      title,
      keywords: $("draft-keywords").value.trim(),
      filename,
      mimeType,
      sizeKB,
      content: content || "",
      dataUrl: dataUrl || "",
      status: "검수대기",
      createdAt: Date.now(),
    });

    e.target.reset();
    statusEl.textContent = "등록 완료!";
    setTimeout(() => {
      statusEl.textContent = "";
    }, 2500);
  } catch (err) {
    console.error(err);
    statusEl.textContent = "초안/파일 등록에 실패했습니다.";
  } finally {
    btn.disabled = false;
  }
});

$("survey-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("survey-title").value.trim();
  if (!title) return;
  await push(roomRef("surveys"), {
    no: $("survey-no").value.trim(),
    title,
    prize: $("survey-prize").value.trim(),
    owner: $("survey-owner").value,
    deadline: $("survey-deadline").value.trim(),
    announce: $("survey-announce").value.trim(),
    status: $("survey-status").value,
    url: $("survey-url").value.trim(),
    note: $("survey-note").value.trim(),
    createdAt: Date.now(),
  });
  e.target.reset();
});

$("blog-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("blog-title").value.trim();
  if (!title) return;
  await push(roomRef("blogs"), {
    platform: $("blog-platform").value,
    status: $("blog-status").value,
    title,
    date: $("blog-date").value.trim(),
    owner: $("blog-owner").value,
    keywords: $("blog-keywords").value.trim(),
    url: $("blog-url").value.trim(),
    createdAt: Date.now(),
  });
  e.target.reset();
});

$("channel-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("channel-name").value.trim();
  if (!name) return;
  const maxSort = cachedChannels.reduce((mx, c) => Math.max(mx, c.sortOrder || 0), 0);
  await push(roomRef("channels"), {
    platform: $("channel-platform").value,
    name,
    url: $("channel-url").value.trim(),
    status: $("channel-status").value,
    memo: $("channel-memo").value.trim(),
    sortOrder: maxSort + 1,
    createdAt: Date.now(),
  });
  e.target.reset();
});

$("revenue-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("revenue-title").value.trim();
  if (!title) return;
  const faceVal = Number($("revenue-face").value || 0);
  const netRaw = $("revenue-net").value.trim();
  const netVal = netRaw === "" ? faceVal : Number(netRaw);
  await push(roomRef("revenues"), {
    date: $("revenue-date").value,
    category: $("revenue-category").value,
    status: $("revenue-status").value,
    title,
    faceAmount: faceVal,
    netAmount: netVal,
    owner: $("revenue-owner").value,
    memo: $("revenue-memo").value.trim(),
    createdAt: Date.now(),
  });
  e.target.reset();
  const now = new Date();
  $("revenue-date").value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
});

$("file-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const files = Array.from($("file-file").files || []);
  const statusEl = $("file-upload-status");
  const btn = $("file-submit-btn");
  if (!files.length) {
    statusEl.textContent = "파일을 선택해 주세요.";
    return;
  }
  const author = $("file-author").value;
  const titleInput = $("file-title").value.trim();

  btn.disabled = true;
  let uploaded = 0;
  const errors = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      statusEl.textContent = `올리는 중... (${i + 1}/${files.length})`;
      if (file.size > FILE_LIMIT_BYTES) {
        errors.push(`${file.name}: 3MB 초과`);
        continue;
      }
      const dataUrl = await readFileAsDataUrl(file);
      const baseTitle = titleInput
        ? files.length > 1
          ? `${titleInput} (${i + 1}/${files.length})`
          : titleInput
        : file.name;
      await push(roomRef("files"), {
        title: baseTitle,
        filename: file.name,
        author,
        mimeType: file.type || "application/octet-stream",
        sizeKB: Math.max(1, Math.round(file.size / 1024)),
        uploadedAt: Date.now() + i,
        dataUrl,
      });
      uploaded += 1;
    }
    $("file-file").value = "";
    $("file-title").value = "";
    statusEl.textContent = errors.length
      ? `${uploaded}건 완료 / 실패 ${errors.length}건 (${errors.join(", ")})`
      : `${uploaded}건 업로드 완료!`;
    setTimeout(() => {
      statusEl.textContent = "";
    }, 4000);
  } catch (err) {
    console.error(err);
    statusEl.textContent = "파일 업로드에 실패했습니다.";
  } finally {
    btn.disabled = false;
  }
});

$("saved-search").addEventListener("input", renderMemos);
$("file-search").addEventListener("input", renderFiles);
$("draft-search").addEventListener("input", renderDrafts);
$("draft-platform-filter").addEventListener("change", renderDrafts);
$("draft-status-filter").addEventListener("change", renderDrafts);
$("survey-search").addEventListener("input", renderSurveys);
$("survey-filter").addEventListener("change", renderSurveys);
$("blog-platform-filter").addEventListener("change", renderBlogs);
$("blog-status-filter").addEventListener("change", renderBlogs);
$("channel-search").addEventListener("input", renderChannels);
$("channel-status-filter").addEventListener("change", renderChannels);
$("revenue-search").addEventListener("input", renderRevenues);
$("revenue-category-filter").addEventListener("change", renderRevenues);
$("revenue-status-filter").addEventListener("change", renderRevenues);

document.addEventListener("click", async (e) => {
  const t = e.target;
  const folderZipBtn = t.closest("[data-folder-zip]");
  if (folderZipBtn) {
    e.preventDefault();
    e.stopPropagation();
    const folderName = decodeURIComponent(folderZipBtn.dataset.folderZip || "");
    const imgs = collectFolderZipImages(folderName);
    if (!imgs.length) {
      alert(`'${folderName}' 폴더에 ZIP으로 묶을 수 있는 이미지가 없어요.`);
      return;
    }
    const prevText = folderZipBtn.textContent;
    folderZipBtn.disabled = true;
    folderZipBtn.textContent = "⏳ 묶는 중...";
    let succeeded = false;
    try {
      await new Promise((r) => setTimeout(r, 30));
      const entries = imgs.map((img, idx) => ({
        name: zipEntryName(img, idx),
        data: dataUrlToUint8Array(img.dataUrl),
      }));
      const blob = buildZipBlob(entries);
      const safeFolder = (folderName || "images").replace(/[\\/:*?"<>|]/g, "_");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${safeFolder}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      succeeded = true;
      folderZipBtn.textContent = `✅ ZIP 완료! (${entries.length}장)`;
      setTimeout(() => {
        folderZipBtn.textContent = prevText;
      }, 1600);
    } catch (err) {
      console.error(err);
      alert("ZIP 생성 중 오류가 발생했습니다.");
    } finally {
      folderZipBtn.disabled = false;
      if (!succeeded) folderZipBtn.textContent = prevText;
    }
    return;
  }
  const folderRichBtn = t.closest("[data-folder-rich-copy]");
  if (folderRichBtn) {
    e.preventDefault();
    e.stopPropagation();
    const draft = cachedDrafts.find((d) => d.id === folderRichBtn.dataset.folderRichCopy);
    if (draft) {
      try {
        await copyRichDraft(draft.content || draft.body || "");
        folderRichBtn.textContent = "✅ 서식 복사됨!";
        setTimeout(() => {
          folderRichBtn.textContent = "✨ 서식 복사";
        }, 1500);
      } catch {
        alert("서식 복사에 실패했습니다. 원문 복사를 이용해 주세요.");
      }
    }
    return;
  }
  const folderCopyBtn = t.closest("[data-folder-copy]");
  if (folderCopyBtn) {
    e.preventDefault();
    e.stopPropagation();
    const draft = cachedDrafts.find((d) => d.id === folderCopyBtn.dataset.folderCopy);
    if (draft) {
      try {
        await navigator.clipboard.writeText(draft.content || draft.body || "");
        folderCopyBtn.textContent = "✅ 복사됨!";
        setTimeout(() => {
          folderCopyBtn.textContent = "📋 본문 복사";
        }, 1500);
      } catch {
        alert("클립보드 복사에 실패했습니다. 초안·파일 탭에서 복사해 주세요.");
      }
    }
    return;
  }
  const openWrap = t.closest("[data-image-open]");
  if (openWrap) {
    const img = cachedImages.find((item) => item.id === openWrap.dataset.imageOpen);
    if (img) {
      const win = window.open();
      if (win) {
        win.document.write(
          `<title>${escapeHtml(img.filename || "image")}</title><body style="margin:0;background:#111;display:flex;align-items:center;justify-content:center;min-height:100vh;"><img src="${img.dataUrl}" style="max-width:100%;max-height:100vh;" /></body>`
        );
      }
    }
    return;
  }
  if (t.dataset.replyOpen) {
    replyingMemoId = replyingMemoId === t.dataset.replyOpen ? null : t.dataset.replyOpen;
    renderMemos();
  } else if (t.dataset.replyCancel) {
    replyingMemoId = null;
    renderMemos();
  } else if (t.dataset.replySave) {
    const id = t.dataset.replySave;
    const card = t.closest(".item-card");
    const textInput = card ? card.querySelector("[data-reply-text]") : null;
    const authorSelect = card ? card.querySelector("[data-reply-author]") : null;
    const text = textInput ? textInput.value.trim() : "";
    const author = authorSelect ? authorSelect.value : "도형님";
    if (!text) return;
    replyingMemoId = null;
    renderMemos();
    await push(roomRef(`memos/${id}/replies`), {
      author,
      text,
      createdAt: Date.now(),
    });
  } else if (t.dataset.replyDel) {
    await remove(roomRef(`memos/${t.dataset.replyDel}`));
  } else if (t.dataset.memoEdit) {
    editingMemoId = t.dataset.memoEdit;
    renderMemos();
  } else if (t.dataset.memoCancel) {
    editingMemoId = null;
    renderMemos();
  } else if (t.dataset.memoSave) {
    const id = t.dataset.memoSave;
    const card = t.closest(".item-card");
    const textEl = card ? card.querySelector("[data-edit-text]") : null;
    const tagEl = card ? card.querySelector("[data-edit-tag]") : null;
    const newText = textEl ? textEl.value.trim() : "";
    const newTag = tagEl ? tagEl.value : "전달";
    if (!newText) return;
    editingMemoId = null;
    renderMemos();
    await update(roomRef(`memos/${id}`), {
      tag: newTag,
      text: newText,
      updatedAt: Date.now(),
    });
  } else if (t.dataset.memoSaveToggle) {
    const id = t.dataset.memoSaveToggle;
    const memo = cachedMemos.find((item) => item.id === id);
    const next = !(memo && memo.saved === true);
    await update(roomRef(`memos/${id}`), { saved: next });
  } else if (t.dataset.memoToggle) {
    const done = t.dataset.done === "true";
    await update(roomRef(`memos/${t.dataset.memoToggle}`), { done: !done });
  } else if (t.dataset.memoDel) {
    await remove(roomRef(`memos/${t.dataset.memoDel}`));
  } else if (t.dataset.imageDel) {
    await remove(roomRef(`images/${t.dataset.imageDel}`));
  } else if (t.dataset.draftRichCopy) {
    const d = cachedDrafts.find((item) => item.id === t.dataset.draftRichCopy);
    if (d && d.content) {
      try {
        await copyRichDraft(d.content);
        t.textContent = "✅ 서식 복사됨!";
        setTimeout(() => (t.textContent = "✨ 서식 복사"), 1400);
      } catch {
        alert("서식 복사에 실패했습니다. 원문 복사를 이용해 주세요.");
      }
    }
  } else if (t.dataset.draftCopy) {
    const d = cachedDrafts.find((item) => item.id === t.dataset.draftCopy);
    if (d && d.content) {
      await navigator.clipboard.writeText(d.content);
      t.textContent = "복사됨!";
      setTimeout(() => (t.textContent = "📋 원문 복사"), 1200);
    }
  } else if (t.dataset.draftDownload) {
    const d = cachedDrafts.find((item) => item.id === t.dataset.draftDownload);
    if (d) {
      const a = document.createElement("a");
      if (d.dataUrl) {
        a.href = d.dataUrl;
      } else if (d.content) {
        const blob = new Blob([d.content], { type: d.mimeType || "text/plain;charset=utf-8" });
        a.href = URL.createObjectURL(blob);
      }
      a.download = d.filename || `draft_${d.id}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (!d.dataUrl && a.href) setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }
  } else if (t.dataset.draftZip) {
    const d = cachedDrafts.find((item) => item.id === t.dataset.draftZip);
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    const btn = t.closest("[data-draft-zip]") || t;
    const prevText = btn.textContent;
    let succeeded = false;
    btn.disabled = true;
    btn.textContent = "⏳ 준비 중...";
    try {
      // 초안 탭에서는 이미지가 아직 안 불러와졌을 수 있으므로 먼저 로딩을 기다린다
      const loaded = await ensureImagesLoaded();
      if (!loaded) {
        alert("이미지 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.");
        return;
      }
      const { folder, images } = collectDraftImages(d);
      if (!folder) {
        alert("이 초안과 연결된 이미지 폴더가 없어요.\n'🖼️ 이미지' 탭에서 사진을 올리거나 폴더 이름을 초안 제목과 맞춰 주세요.");
        return;
      }
      if (!images.length) {
        alert(`'${folder}' 폴더에 ZIP으로 묶을 이미지가 없어요.`);
        return;
      }
      btn.textContent = "⏳ 압축 중...";
      // 버튼 문구가 화면에 그려질 시간을 준다
      await new Promise((r) => setTimeout(r, 30));
      const entries = images.map((img, idx) => ({
        name: zipEntryName(img, idx),
        data: dataUrlToUint8Array(img.dataUrl),
      }));
      const blob = buildZipBlob(entries);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = draftZipFileName(d);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      succeeded = true;
      btn.textContent = `✅ ZIP 완료! (${entries.length}장)`;
      setTimeout(() => {
        btn.textContent = prevText;
      }, 1800);
    } catch (err) {
      console.error("draft zip failed", err);
      alert("이미지 ZIP 생성 중 오류가 발생했습니다.");
    } finally {
      btn.disabled = false;
      if (!succeeded) btn.textContent = prevText;
    }
  } else if (t.dataset.draftDel) {
    await remove(roomRef(`drafts/${t.dataset.draftDel}`));
  } else if (t.dataset.fileDel) {
    const target = cachedFiles.find((item) => item.id === t.dataset.fileDel);
    const label = target ? target.title || target.filename : "이 파일";
    if (window.confirm(`'${label}' 자료를 삭제할까요?`)) {
      await remove(roomRef(`files/${t.dataset.fileDel}`));
    }
  } else if (t.dataset.surveyDel) {
    await remove(roomRef(`surveys/${t.dataset.surveyDel}`));
  } else if (t.dataset.blogDel) {
    await remove(roomRef(`blogs/${t.dataset.blogDel}`));
  } else if (t.dataset.channelEdit) {
    editingChannelId = t.dataset.channelEdit;
    renderChannels();
  } else if (t.dataset.channelCancel) {
    editingChannelId = null;
    renderChannels();
  } else if (t.dataset.channelSave) {
    const id = t.dataset.channelSave;
    const name = $(`channel-edit-name-${id}`).value.trim();
    if (!name) return;
    await update(roomRef(`channels/${id}`), {
      platform: $(`channel-edit-platform-${id}`).value.trim() || "기타",
      status: $(`channel-edit-status-${id}`).value,
      name,
      url: $(`channel-edit-url-${id}`).value.trim(),
      memo: $(`channel-edit-memo-${id}`).value.trim(),
      updatedAt: Date.now(),
    });
    editingChannelId = null;
    renderChannels();
  } else if (t.dataset.channelDel) {
    await remove(roomRef(`channels/${t.dataset.channelDel}`));
  } else if (t.dataset.revEdit) {
    editingRevenueId = t.dataset.revEdit;
    renderRevenues();
  } else if (t.dataset.revCancel) {
    editingRevenueId = null;
    renderRevenues();
  } else if (t.dataset.revSave) {
    const id = t.dataset.revSave;
    const title = $(`rev-edit-title-${id}`).value.trim();
    if (!title) return;
    const faceVal = Number($(`rev-edit-face-${id}`).value || 0);
    const netRaw = $(`rev-edit-net-${id}`).value.trim();
    const netVal = netRaw === "" ? faceVal : Number(netRaw);
    await update(roomRef(`revenues/${id}`), {
      date: $(`rev-edit-date-${id}`).value,
      category: $(`rev-edit-category-${id}`).value,
      status: $(`rev-edit-status-${id}`).value,
      title,
      faceAmount: faceVal,
      netAmount: netVal,
      owner: $(`rev-edit-owner-${id}`).value,
      memo: $(`rev-edit-memo-${id}`).value.trim(),
      updatedAt: Date.now(),
    });
    editingRevenueId = null;
    renderRevenues();
  } else if (t.dataset.revDel) {
    await remove(roomRef(`revenues/${t.dataset.revDel}`));
  } else if (t.dataset.copy) {
    const text = $(t.dataset.copy).textContent;
    await navigator.clipboard.writeText(text);
    t.textContent = "복사됨!";
    setTimeout(() => (t.textContent = "복사"), 1200);
  }
});

document.addEventListener("change", async (e) => {
  const t = e.target;
  if (t.dataset.surveyStatus) {
    await update(roomRef(`surveys/${t.dataset.surveyStatus}`), { status: t.value });
  } else if (t.dataset.blogStatus) {
    await update(roomRef(`blogs/${t.dataset.blogStatus}`), { status: t.value });
  } else if (t.dataset.draftStatus) {
    await update(roomRef(`drafts/${t.dataset.draftStatus}`), { status: t.value });
  } else if (t.dataset.channelStatus) {
    await update(roomRef(`channels/${t.dataset.channelStatus}`), {
      status: t.value,
      updatedAt: Date.now(),
    });
  } else if (t.dataset.revStatus) {
    await update(roomRef(`revenues/${t.dataset.revStatus}`), {
      status: t.value,
      updatedAt: Date.now(),
    });
  }
});

// =========================================
// 서식 복사(마크다운 표 → HTML 표) & 순서대로 ZIP 다운로드
// =========================================
function inlineMdToHtml(str) {
  let s = escapeHtml(str);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  return s;
}

function isTableDivider(line) {
  const t = line.trim();
  if (!t.includes("|")) return false;
  const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.length >= 1 && cells.every((c) => /^\s*:?-{2,}:?\s*$/.test(c));
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function markdownToRichHtml(md) {
  const raw = String(md || "").replace(/\r\n/g, "\n");
  // 이미 HTML 테이블/태그가 중심인 초안이면 그대로 반환
  if (/<table[\s>]/i.test(raw) && !/\n\|[^\n]+\|\n\|[\s:|-]+\|/m.test(raw)) {
    return raw;
  }
  const lines = raw.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 마크다운 표
    if (trimmed.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes("|") && !isTableDivider(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thStyle =
        'style="border:1px solid #d0d7de;padding:8px 10px;background:#f6f8fa;text-align:left;font-weight:700;"';
      const tdStyle = 'style="border:1px solid #d0d7de;padding:8px 10px;"';
      let tbl = '<table border="1" cellspacing="0" cellpadding="8" style="border-collapse:collapse;width:100%;margin:12px 0;font-size:14px;border:1px solid #d0d7de;"><tbody><tr>';
      headers.forEach((h) => {
        tbl += `<th ${thStyle}>${inlineMdToHtml(h)}</th>`;
      });
      tbl += "</tr>";
      rows.forEach((r) => {
        tbl += "<tr>";
        for (let c = 0; c < headers.length; c++) {
          tbl += `<td ${tdStyle}>${inlineMdToHtml(r[c] || "")}</td>`;
        }
        tbl += "</tr>";
      });
      tbl += "</tbody></table>";
      out.push(tbl);
      continue;
    }

    // 제목
    const hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      const lvl = Math.min(4, Math.max(2, hm[1].length));
      out.push(`<h${lvl} style="margin:16px 0 8px;">${inlineMdToHtml(hm[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // 구분선
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // 인용구
    if (trimmed.startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(inlineMdToHtml(lines[i].trim().replace(/^>\s?/, "")));
        i++;
      }
      out.push(
        `<blockquote style="border-left:3px solid #ccc;padding:4px 12px;margin:10px 0;color:#444;">${qLines.join("<br />")}</blockquote>`
      );
      continue;
    }

    // 순서 없는 목록
    if (/^[-*]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(`<li>${inlineMdToHtml(lines[i].trim().replace(/^[-*]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // 순서 있는 목록
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${inlineMdToHtml(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // 일반 문단
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith(">") &&
      !/^[-*]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,})$/.test(lines[i].trim()) &&
      !(lines[i].trim().includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1]))
    ) {
      pLines.push(inlineMdToHtml(lines[i].trim()));
      i++;
    }
    if (pLines.length) {
      out.push(`<p style="margin:0 0 10px;line-height:1.7;">${pLines.join("<br />")}</p>`);
    }
  }
  return out.join("\n");
}

async function copyRichDraft(text) {
  const bodyHtml = markdownToRichHtml(text);
  const fullHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><!--StartFragment-->${bodyHtml}<!--EndFragment--></body></html>`;
  if (navigator.clipboard && window.ClipboardItem) {
    try {
      const item = new ClipboardItem({
        "text/html": new Blob([fullHtml], { type: "text/html" }),
        "text/plain": new Blob([text], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
      return;
    } catch {
      // fallback below
    }
  }
  const box = document.createElement("div");
  box.style.position = "fixed";
  box.style.left = "0";
  box.style.top = "0";
  box.style.width = "1px";
  box.style.height = "1px";
  box.style.opacity = "0.01";
  box.style.overflow = "hidden";
  box.style.pointerEvents = "none";
  box.style.background = "#fff";
  box.style.color = "#000";
  box.innerHTML = bodyHtml;
  document.body.appendChild(box);
  const range = document.createRange();
  range.selectNodeContents(box);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  const ok = document.execCommand("copy");
  sel.removeAllRanges();
  box.remove();
  if (!ok) {
    await navigator.clipboard.writeText(text);
  }
}

// ── 초안 카드 📦 이미지 ZIP ─────────────────────────────────────────────
/** order 90 이상은 모자이크 전 원본(중복)이라 ZIP에서 제외하는 기존 관례 */
const RAW_DUPLICATE_ORDER_MIN = 90;
const ZIP_PLATFORM_SUFFIX_RE = /\s*[\(（]\s*(티스토리|구글\s*블로거|네이버|naver|tistory|blogger)\s*[\)）]\s*$/i;

function normZipKey(str) {
  return String(str || "")
    .toLowerCase()
    .replace(ZIP_PLATFORM_SUFFIX_RE, "")
    .replace(/[\s\-_·.,:;!?'"“”‘’()\[\]{}|/\\~+&]+/g, "");
}

function zipFolderTokens(str) {
  return String(str || "")
    .toLowerCase()
    .replace(ZIP_PLATFORM_SUFFIX_RE, "")
    .split(/[^0-9a-z가-힣]+/)
    .filter((t) => t.length >= 2);
}

/** 파일명에서 플랫폼·날짜·확장자를 떼어 같은 주제 형제 초안(네이버/티스토리/구글) 묶음을 찾는 열쇠 */
function draftTopicSlug(d) {
  let s = String(d.filename || "")
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "");
  s = s.replace(/20\d{6}|\d{8}/g, "");
  s = s.replace(/(naver|tistory|blogger|en|kr|eng|v\d+|초안|영문블로거|영문|블로그|네이버블로그|티스토리|구글블로거|구글)/g, "");
  return s.replace(/[^0-9a-z가-힣]+/g, "");
}

/** 폴더명 하나와 초안 하나의 유사도 (0 = 매칭 안 함) */
function scoreDraftFolder(draft, folderName) {
  const hayRaw = [draft.title, draft.filename, draft.keywords].filter(Boolean).join(" ");
  const hayNorm = normZipKey(hayRaw);
  const core = normZipKey(folderName);
  if (core.length >= 3 && hayNorm.includes(core)) return 1;
  const ft = zipFolderTokens(folderName);
  if (!ft.length) return 0;
  const hayTokens = new Set(zipFolderTokens(hayRaw));
  const hits = ft.filter((t) => hayTokens.has(t) || hayNorm.includes(t));
  if (hits.length < 2) return 0;
  const ratio = hits.length / ft.length;
  if (ratio < 0.6) return 0;
  // 폴더에 영문 브랜드 토큰(예: MGM)이 있으면 그 중 하나는 반드시 맞아야 한다 (엉뚱한 폴더 매칭 방지)
  const latin = ft.filter((t) => /[a-z]/.test(t));
  if (latin.length && !latin.some((t) => hits.includes(t))) return 0;
  const longest = ft.reduce((a, b) => (b.length > a.length ? b : a), ft[0]);
  if (!hits.includes(longest) && ratio < 0.75) return 0;
  return ratio;
}

/**
 * 초안 → 이미지 폴더 매칭
 * 1) 이미지 레코드에 저장된 draftId 직접 연결
 * 2) 폴더명 ↔ 초안 제목·키워드·파일명 유사도
 * 3) 같은 주제(파일명 슬러그) 형제 초안이 쓰는 폴더 공유
 */
function findDraftImageFolder(draft) {
  const folderNames = Array.from(
    new Set(cachedImages.map((img) => String(img.folder || "").trim()).filter(Boolean))
  );
  if (!folderNames.length) return null;
  const map = new Map();
  cachedImages.forEach((img) => {
    if (img.draftId && img.folder && !map.has(img.draftId)) map.set(img.draftId, String(img.folder).trim());
  });
  cachedDrafts.forEach((d) => {
    if (map.has(d.id)) return;
    let best = null;
    folderNames.forEach((f) => {
      const sc = scoreDraftFolder(d, f);
      if (sc > 0 && (!best || sc > best.sc)) best = { f, sc };
    });
    if (best) map.set(d.id, best.f);
  });
  const slugToFolder = new Map();
  map.forEach((f, id) => {
    const d = cachedDrafts.find((x) => x.id === id);
    const sl = d ? draftTopicSlug(d) : "";
    if (sl && !slugToFolder.has(sl)) slugToFolder.set(sl, f);
  });
  cachedDrafts.forEach((d) => {
    if (map.has(d.id)) return;
    const sl = draftTopicSlug(d);
    if (sl && slugToFolder.has(sl)) map.set(d.id, slugToFolder.get(sl));
  });
  return map.get(draft.id) || null;
}

function isMosaicImage(img) {
  return /mosaic/i.test(`${img.filename || ""} ${img.name || ""}`) || /모자이크본/.test(`${img.title || ""}`);
}

function imageOrderValue(img) {
  if (typeof img.order === "number" && Number.isFinite(img.order)) return img.order;
  if (img.order === undefined || img.order === null || img.order === "") return Infinity;
  const n = Number(img.order);
  return Number.isFinite(n) ? n : Infinity;
}

/**
 * 모자이크 전 원본(업로드용이 아닌 중복) 여부
 * - 관례 1: order >= 90
 * - 관례 2: 파일명이 raw_ 로 시작
 */
function isRawDuplicateImage(img) {
  if (imageOrderValue(img) >= RAW_DUPLICATE_ORDER_MIN) return true;
  const nm = String(img.filename || img.name || "").trim();
  return /^raw[_-]/i.test(nm);
}

/** order 숫자 오름차순 → 동률이면 원본 먼저·모자이크 나중 → createdAt → 파일명 순으로 안정 정렬 */
function sortZipImages(imgs) {
  return imgs.slice().sort((a, b) => {
    const ao = imageOrderValue(a);
    const bo = imageOrderValue(b);
    if (ao !== bo) return ao - bo;
    const am = isMosaicImage(a) ? 1 : 0;
    const bm = isMosaicImage(b) ? 1 : 0;
    if (am !== bm) return am - bm;
    const ac = Number(a.createdAt || 0);
    const bc = Number(b.createdAt || 0);
    if (ac !== bc) return ac - bc;
    return String(a.filename || a.name || a.id).localeCompare(String(b.filename || b.name || b.id));
  });
}

/** 폴더 하나에서 ZIP에 넣을 이미지만 골라 정렬 (모자이크 전 원본 제외) */
function collectFolderZipImages(folderName) {
  const usable = cachedImages.filter((img) => {
    if (String(img.folder || "").trim() !== folderName) return false;
    return !isRawDuplicateImage(img);
  });
  return sortZipImages(usable);
}

/** 초안에 연결된 폴더와, 그 안에서 ZIP에 넣을 이미지(모자이크 전 원본 제외)를 돌려준다 */
function collectDraftImages(draft) {
  const folder = findDraftImageFolder(draft);
  if (!folder) return { folder: null, images: [] };
  return { folder, images: collectFolderZipImages(folder) };
}

function dataUrlExtension(dataUrl) {
  const m = /^data:image\/([a-z0-9.+-]+)/i.exec(String(dataUrl || ""));
  if (!m) return "jpg";
  const sub = m[1].toLowerCase();
  if (sub === "jpeg" || sub === "jpg") return "jpg";
  if (sub === "svg+xml") return "svg";
  return sub;
}

/** 정렬된 순서(index) 기준으로 01_, 02_ … 새 번호를 붙이고 기존 숫자 접두사(07_ 등)는 제거 */
function zipEntryName(img, idx) {
  const prefix = String(idx + 1).padStart(2, "0") + "_";
  // filename을 쓰는 레코드도 있고 name을 쓰는 레코드도 있어 둘 다 본다 (예: 우메다 01~06은 name)
  let raw = String(img.filename || img.name || img.title || "").trim().replace(/[\\/:*?"<>|]+/g, "_");
  let ext = "";
  const em = raw.match(/\.([a-z0-9]{2,5})$/i);
  if (em) {
    ext = em[1].toLowerCase();
    raw = raw.slice(0, -em[0].length);
  }
  raw = raw.replace(/^\d+[_-]\s*/, "").trim();
  if (!raw) raw = `image_${img.id || idx + 1}`;
  if (!ext) ext = dataUrlExtension(img.dataUrl);
  return `${prefix}${raw}.${ext}`;
}

function draftZipFileName(draft) {
  let base = String(draft.title || draft.filename || "초안")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  if (base.length > 60) base = base.slice(0, 60).trim();
  if (!base) base = "초안";
  return `${base}_이미지_순서대로.zip`;
}

function dataUrlToUint8Array(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBlob(entries) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;

  entries.forEach((entry) => {
    const nameBytes = enc.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    locals.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centrals.push(ch);

    offset += lh.length + data.length;
  });

  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...locals, ...centrals, eocd], { type: "application/zip" });
}

// 자동 잠금 해제 시도 (세션 유지 시)
const savedPin = sessionStorage.getItem("pickle_office_pin");
if (savedPin) {
  tryUnlock(savedPin);
}
