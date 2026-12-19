// AI 4コマ漫画工房 体験会版 (2026-12-20 鹿児島体験会用)
// 既存の伝言ゲーム Worker とは別アプリ。
// 参加者は自動セッションで合言葉入力なし。スタッフは ?staff=1 から合言葉で入り、
// 参加者枠とは分離した予約枠を使う。合言葉と署名鍵は Worker secret
// (APP_ACCESS_CODE / SESSION_SECRET) のみで保持し、公開ソースには埋め込まない。
// 生成は Durable Object (LimitGuard) がサーバー側で日次総量・IP別回数・間隔を
// 原子的に予約してからでないと実行しない。制限基盤が無い場合は生成せず
// テンプレート描画へ誘導する (無制限開放しない)。

const IMAGE_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";
const PROMPT_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const COOKIE = "koma_session";
const SESSION_MAX_AGE = 60 * 60 * 12;
// 無料枠 (Workers AI 10,000 neurons/日, 00:00 UTC リセット) の内側に収める上限。
// 画像 1024x1024 は約104 neurons/回 + 文章変換が少し。合計60回/日で約6,500 neurons。
const LIMITS = {
  guest: { session: 5, ipPerDay: 15, globalPerDay: 40, minIntervalMs: 25_000 },
  staff: { session: 30, ipPerDay: 30, globalPerDay: 20, minIntervalMs: 8_000 },
};
const MAX_CONCURRENT = 2;
const inFlight = new Set();
let inFlightCount = 0;

const STYLES = {
  anime: "vibrant modern Japanese anime illustration, clean bold outlines, vivid colors",
  storybook: "warm colorful storybook illustration, soft shapes, cheerful colors",
  pop: "bold pop-art comic illustration, halftone dots, saturated neon colors, thick black outlines",
  cinematic: "colorful cinematic digital illustration, dramatic lighting, detailed scenery",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" && request.method === "GET") {
        return html(HTML);
      }
      if (url.pathname === "/api/health" && request.method === "GET") {
        return json({ ready: secretsReady(env), app: "ai-4koma-taikenkai", version: "2026-12-20-2", mode: "auto-session", dailyCap: LIMITS.guest.globalPerDay + LIMITS.staff.globalPerDay });
      }
      if (url.pathname === "/api/start" && request.method === "POST") {
        // 参加者用自動セッション。合言葉入力は不要だが、同一オリジン画面からの
        // 開始だけを受け付け、生成回数はセッション/IP/日次総量で制限する。
        if (!validClientRequest(request, url)) return json({ error: "不正なリクエストです。" }, 403);
        if (!secretsReady(env)) return json({ error: "初期設定がまだ完了していません。テンプレート描画で完成できます。" }, 503);
        const existing = await readSession(request, env);
        if (existing) {
          return json({ ok: true, role: existing.role, remaining: Math.max(0, LIMITS[existing.role].session - existing.count) });
        }
        const token = await makeToken(env.SESSION_SECRET, 0, "guest");
        return json({ ok: true, role: "guest", remaining: LIMITS.guest.session }, 200, { "Set-Cookie": cookie(token) });
      }
      if (url.pathname === "/api/login" && request.method === "POST") {
        if (!validClientRequest(request, url)) return json({ error: "不正なリクエストです。" }, 403);
        if (!secretsReady(env)) return json({ error: "初期設定がまだ完了していません。スタッフにお知らせください。" }, 503);
        const body = await readJson(request);
        const code = typeof body?.code === "string" ? body.code.trim() : "";
        if (!code || !(await safeEqual(code, env.APP_ACCESS_CODE))) {
          await new Promise((resolve) => setTimeout(resolve, 900));
          return json({ error: "合言葉が違います。スタッフに確認してください。" }, 401);
        }
        const token = await makeToken(env.SESSION_SECRET, 0, "staff");
        return json({ ok: true, role: "staff", remaining: LIMITS.staff.session }, 200, { "Set-Cookie": cookie(token) });
      }
      if (url.pathname === "/api/session" && request.method === "GET") {
        if (!secretsReady(env)) return json({ authenticated: false, remaining: 0 });
        const s = await readSession(request, env);
        return json({ authenticated: Boolean(s), role: s ? s.role : null, remaining: s ? Math.max(0, LIMITS[s.role].session - s.count) : 0 });
      }
      if (url.pathname === "/api/generate" && request.method === "POST") {
        if (!validClientRequest(request, url)) return json({ error: "不正なリクエストです。" }, 403);
        if (!secretsReady(env)) return json({ error: "初期設定がまだ完了していません。テンプレート描画で完成できます。" }, 503);
        const s = await readSession(request, env);
        if (!s) return json({ error: "セッションが切れました。ページを再読み込みしてください。" }, 401);
        if (s.count >= LIMITS[s.role].session) {
          return json({ error: "この端末の生成上限に達しました。テンプレート描画で完成させるか、スタッフにお声がけください。" }, 429);
        }
        const body = await readJson(request);
        const answers = normalizeAnswers(body?.answers);
        if (!answers) return json({ error: "5つの質問すべてに答えてください。" }, 400);
        const style = STYLES[body?.style] ? body.style : "anime";

        // 連打・同時実行防止 (同一 isolate 内) + サーバー側総量予約 (Durable Object)。
        const ipHash = await hashIp(request, env);
        if (inFlight.has(ipHash) || inFlightCount >= MAX_CONCURRENT) {
          return json({ error: "いま生成中です。少し待ってからもう一度お試しください。" }, 429);
        }
        inFlight.add(ipHash); inFlightCount++;
        try {
          const reserve = await reserveGeneration(env, s.role, ipHash);
          if (!reserve.ok) return json({ error: reserve.error }, 429);
          return await generateComic(env, answers, style, s);
        } finally {
          inFlight.delete(ipHash); inFlightCount--;
        }
      }
      return json({ error: "ページが見つかりません。" }, 404);
    } catch (error) {
      console.error(JSON.stringify({ event: "error", path: url.pathname, name: error && error.name }));
      return json({ error: "生成に失敗しました。テンプレート描画で完成させることもできます。" }, 502);
    }
  },
};

async function generateComic(env, answers, style, s) {
  const english = await translateScenes(env, answers);
  const prompt = [
    "One single image containing a clean 2x2 grid of four equal comic panels separated by thick white gutters and black panel borders.",
    "The same main character with identical appearance, outfit and colors appears in all four panels, in reading order left-to-right, top-to-bottom.",
    "Panel 1 (top-left): " + english[0],
    "Panel 2 (top-right): " + english[1],
    "Panel 3 (bottom-left): " + english[2],
    "Panel 4 (bottom-right): " + english[3],
    "Visual style: " + STYLES[style] + ".",
    "ABSOLUTELY NO TEXT: no letters, words, captions, speech bubbles, signs, logos or watermarks anywhere.",
    "Safe, cheerful, non-graphic scene for a public family event.",
  ].join(" ");

  const form = new FormData();
  form.append("prompt", prompt);
  form.append("width", "1024");
  form.append("height", "1024");
  const formResponse = new Response(form);
  if (!formResponse.body) throw new Error("AI_FORM_BODY_MISSING");
  const generated = await env.AI.run(IMAGE_MODEL, {
    multipart: {
      body: formResponse.body,
      contentType: formResponse.headers.get("content-type") || "multipart/form-data",
    },
  });
  if (!generated || !generated.image) throw new Error("AI_IMAGE_MISSING");

  const token = await makeToken(env.SESSION_SECRET, s.count + 1, s.role);
  return json(
    { image: "data:image/jpeg;base64," + generated.image, remaining: LIMITS[s.role].session - s.count - 1 },
    200,
    { "Set-Cookie": cookie(token) }
  );
}

function secretsReady(env) {
  return Boolean(env.APP_ACCESS_CODE && env.SESSION_SECRET && env.SESSION_SECRET.length >= 32 && env.AI && env.LIMITS);
}

async function translateScenes(env, answers) {
  const [hero, start, event, twist, punch] = answers;
  const jp = [
    "主役: " + hero,
    "1コマ目（始まり）: " + start,
    "2コマ目（出来事）: " + event,
    "3コマ目（展開）: " + twist,
    "4コマ目（オチ）: " + punch,
  ].join("\n");
  const result = await env.AI.run(PROMPT_MODEL, {
    messages: [
      {
        role: "system",
        content: [
          "Convert the Japanese four-panel comic outline into exactly four short English visual scene descriptions, one per line, numbered 1. to 4.",
          "Keep the same main character description repeated in every line so the character stays identical.",
          "Use only facts given; do not invent names, ages, genders or places that are not stated.",
          "No dialogue, captions, letters, signs or logos. Output only the four numbered lines.",
        ].join(" "),
      },
      { role: "user", content: jp },
    ],
    max_tokens: 400,
    temperature: 0.2,
  });
  const text = result && typeof result.response === "string" ? result.response : "";
  const lines = text
    .split("\n")
    .map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim())
    .filter((l) => l.length > 3);
  if (lines.length >= 4) return lines.slice(0, 4).map((l) => l.slice(0, 400));
  // 翻訳が崩れたら日本語のまま渡す（画像モデル側で解釈させる）
  return [hero + "、" + start, hero + "、" + event, hero + "、" + twist, hero + "、" + punch];
}

function normalizeAnswers(value) {
  if (!Array.isArray(value) || value.length !== 5) return null;
  const out = value.map((v) =>
    typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) : ""
  );
  return out.every((v) => v.length >= 1) ? out : null;
}

async function readJson(request) {
  const ct = request.headers.get("Content-Type") || "";
  if (!ct.toLowerCase().includes("application/json")) return null;
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function validClientRequest(request, url) {
  // ブラウザ画面からの同一オリジン POST のみ。Origin 必須 + 専用ヘッダで
  // 他サイトのフォームや単純なスクリプト連打を弾く (上限そのものは LimitGuard)。
  return request.headers.get("Origin") === url.origin &&
    request.headers.get("X-Koma-Client") === "1";
}

async function hashIp(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return (await hmac(env.SESSION_SECRET, "ip:" + ip)).slice(0, 32);
}

async function reserveGeneration(env, role, ipHash) {
  const stub = env.LIMITS.get(env.LIMITS.idFromName("global"));
  const res = await stub.fetch("https://limit-guard/reserve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role, ipHash }),
  });
  const data = await res.json().catch(() => null);
  if (res.ok && data && data.ok) return { ok: true };
  return { ok: false, error: (data && data.error) || "生成上限を確認できませんでした。テンプレート描画で完成できます。" };
}

// 日次総量・IP別回数・最小間隔を単一インスタンスで直列化して予約する。
// カウンタは UTC 日付キーで持ち、Workers AI 無料枠のリセット (00:00 UTC) と揃える。
export class LimitGuard {
  constructor(state) {
    this.state = state;
    this.chain = Promise.resolve();
  }
  async fetch(request) {
    const run = () => this.reserve(request);
    const result = this.chain.then(run, run);
    this.chain = result.then(() => {}, () => {});
    return result;
  }
  async reserve(request) {
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "不正なリクエストです。" }, 400); }
    const role = body && body.role === "staff" ? "staff" : "guest";
    const ipHash = body && typeof body.ipHash === "string" ? body.ipHash.slice(0, 64) : "unknown";
    const lim = LIMITS[role];
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const globalKey = "g:" + day + ":" + role;
    const ipKey = "ip:" + day + ":" + role + ":" + ipHash;
    const [globalCount, ipRec] = await Promise.all([
      this.state.storage.get(globalKey),
      this.state.storage.get(ipKey),
    ]);
    const g = typeof globalCount === "number" ? globalCount : 0;
    const rec = ipRec && typeof ipRec === "object" ? ipRec : { count: 0, last: 0 };
    if (g >= lim.globalPerDay) {
      return json({ ok: false, error: "今日のAI生成枠を使い切りました。テンプレート描画で完成できます。" }, 429);
    }
    if (rec.count >= lim.ipPerDay) {
      return json({ ok: false, error: "この回線の今日の生成上限に達しました。テンプレート描画で完成できます。" }, 429);
    }
    if (now - rec.last < lim.minIntervalMs) {
      return json({ ok: false, error: "少し間を空けてからもう一度お試しください。" }, 429);
    }
    // 生成前に予約として数える。失敗しても枠は戻さない (課金・連打防止を優先)。
    await this.state.storage.put(globalKey, g + 1);
    await this.state.storage.put(ipKey, { count: rec.count + 1, last: now });
    return json({ ok: true, globalUsed: g + 1, ipUsed: rec.count + 1 });
  }
}

// ---- 署名セッション (HMAC-SHA256) ----
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return b64url(new Uint8Array(sig));
}
function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function makeToken(secret, count, role) {
  const payload = JSON.stringify({ c: count, role: role === "staff" ? "staff" : "guest", exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE });
  const body = b64url(new TextEncoder().encode(payload));
  return body + "." + (await hmac(secret, body));
}
async function readSession(request, env) {
  const raw = readCookie(request, COOKIE);
  if (!raw) return null;
  const [body, sig] = raw.split(".");
  if (!body || !sig) return null;
  if (!(await safeEqual(sig, await hmac(env.SESSION_SECRET, body)))) return null;
  try {
    const payload = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    if (!payload || typeof payload.c !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return { count: payload.c, role: payload.role === "staff" ? "staff" : "guest" };
  } catch {
    return null;
  }
}
function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}
function cookie(token) {
  return COOKIE + "=" + token + "; Path=/; Max-Age=" + SESSION_MAX_AGE + "; HttpOnly; Secure; SameSite=Lax";
}
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
function html(body) {
  return new Response(body, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Content-Security-Policy":
        "default-src 'self'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

const HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI 4コマ漫画工房 体験会版</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  :root { --pink:#ff2e88; --cyan:#00e5ff; --yellow:#ffe600; --bg:#0a0620; }
  body { font-family: "Hiragino Kaku Gothic ProN","Noto Sans JP",sans-serif; background: radial-gradient(1200px 700px at 20% -10%, #2b0a5e 0%, transparent 60%), radial-gradient(1000px 600px at 110% 10%, #003a4d 0%, transparent 55%), var(--bg); color:#fff; min-height:100vh; overflow-x:hidden; }
  .stars { position:fixed; inset:0; pointer-events:none; background-image: radial-gradient(2px 2px at 12% 22%, #fff8, transparent), radial-gradient(2px 2px at 78% 12%, #fff6, transparent), radial-gradient(3px 3px at 88% 66%, #ff2e8866, transparent), radial-gradient(2px 2px at 34% 78%, #00e5ff66, transparent), radial-gradient(2px 2px at 58% 38%, #fff5, transparent); }
  main { max-width: 880px; margin: 0 auto; padding: 28px 18px 60px; position:relative; }
  .badge { display:inline-block; background:var(--yellow); color:#111; font-weight:900; padding:6px 16px; border-radius:999px; transform:rotate(-2deg); font-size:15px; box-shadow:0 0 24px #ffe60088; }
  h1 { font-size: clamp(38px, 8vw, 68px); line-height:1.08; margin:14px 0 8px; font-weight:900; letter-spacing:.02em; text-shadow: 0 0 18px #ff2e88aa, 4px 4px 0 #00e5ff55; }
  h1 .neon { color:var(--cyan); text-shadow:0 0 22px var(--cyan); }
  .lead { font-size: clamp(17px,3.4vw,22px); color:#e8e4ff; margin-bottom:22px; line-height:1.6; }
  .card { background: rgba(255,255,255,.06); border:2px solid rgba(0,229,255,.45); border-radius:24px; padding:26px 22px; box-shadow: 0 0 40px rgba(0,229,255,.18), inset 0 0 60px rgba(255,46,136,.06); backdrop-filter: blur(6px); }
  .step-label { color:var(--yellow); font-weight:900; font-size:16px; letter-spacing:.15em; }
  .question { font-size: clamp(26px,5.4vw,38px); font-weight:900; margin:8px 0 18px; line-height:1.35; }
  .options { display:grid; grid-template-columns: repeat(auto-fit,minmax(210px,1fr)); gap:12px; }
  .opt { font-size:20px; font-weight:800; text-align:left; padding:18px; border-radius:16px; border:3px solid rgba(255,255,255,.25); background:rgba(255,255,255,.07); color:#fff; cursor:pointer; transition:.15s; line-height:1.45; }
  .opt:hover { border-color:var(--cyan); transform:translateY(-2px); }
  .opt.selected { border-color:var(--pink); background:rgba(255,46,136,.22); box-shadow:0 0 22px rgba(255,46,136,.55); }
  .free { margin-top:16px; }
  .free label { font-size:15px; color:#cfc9ff; font-weight:700; }
  input[type=text], input[type=password] { width:100%; font-size:21px; padding:16px; border-radius:14px; border:3px solid rgba(255,255,255,.3); background:rgba(0,0,0,.45); color:#fff; margin-top:8px; }
  input:focus { outline:none; border-color:var(--cyan); box-shadow:0 0 18px rgba(0,229,255,.5); }
  .nav { display:flex; gap:12px; margin-top:24px; flex-wrap:wrap; }
  .btn { font-size:22px; font-weight:900; padding:18px 30px; border-radius:999px; border:none; cursor:pointer; transition:.15s; }
  .btn-primary { background:linear-gradient(90deg,var(--pink),#ff7a00); color:#fff; box-shadow:0 0 30px rgba(255,46,136,.65); flex:1; min-width:220px; }
  .btn-primary:hover { transform:scale(1.03); }
  .btn-primary:disabled { opacity:.4; transform:none; cursor:not-allowed; }
  .btn-ghost { background:transparent; color:#cfc9ff; border:3px solid rgba(255,255,255,.35); }
  .btn-cyan { background:linear-gradient(90deg,#00b8d9,var(--cyan)); color:#04222b; box-shadow:0 0 30px rgba(0,229,255,.55); flex:1; min-width:220px; }
  .progress { height:14px; background:rgba(255,255,255,.14); border-radius:999px; overflow:hidden; margin:18px 0; }
  .progress > div { height:100%; background:linear-gradient(90deg,var(--cyan),var(--pink),var(--yellow)); border-radius:999px; transition:width .4s; box-shadow:0 0 16px rgba(255,46,136,.8); }
  .note { font-size:15px; color:#bdb4ff; margin-top:16px; line-height:1.7; }
  .error { background:rgba(255,60,60,.16); border:2px solid #ff5a5a; color:#ffd7d7; padding:16px; border-radius:14px; font-size:18px; font-weight:700; margin-top:16px; line-height:1.6; }
  .hidden { display:none !important; }
  .gen { text-align:center; padding:34px 10px; }
  .orb { width:150px; height:150px; margin:0 auto 22px; border-radius:50%; background:conic-gradient(from 0deg,var(--pink),var(--yellow),var(--cyan),#7c4dff,var(--pink)); animation:spin 1.6s linear infinite; box-shadow:0 0 60px rgba(255,46,136,.8),0 0 120px rgba(0,229,255,.5); position:relative; }
  .orb::after { content:""; position:absolute; inset:16px; border-radius:50%; background:#12083a; }
  .orb span { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:52px; font-weight:900; z-index:1; color:#fff; text-shadow:0 0 18px var(--cyan); animation:spinr 1.6s linear infinite; }
  @keyframes spin { to { transform:rotate(360deg); } }
  @keyframes spinr { to { transform:rotate(-360deg); } }
  .gen-msg { font-size:26px; font-weight:900; }
  .gen-sub { color:#cfc9ff; margin-top:10px; font-size:17px; line-height:1.7; }
  canvas#comic { width:100%; height:auto; border-radius:18px; border:4px solid #fff; box-shadow:0 0 50px rgba(0,229,255,.45), 0 24px 60px rgba(0,0,0,.6); background:#fff; }
  .result-title { font-size:clamp(28px,6vw,42px); font-weight:900; text-align:center; margin-bottom:16px; text-shadow:0 0 20px rgba(255,230,0,.7); }
  .mode-label { text-align:center; font-weight:800; color:var(--cyan); margin-bottom:14px; font-size:17px; }
  footer { text-align:center; color:#8f86c9; font-size:14px; margin-top:34px; line-height:1.8; }
</style>
</head>
<body>
<div class="stars"></div>
<main>
  <span class="badge">体験会スペシャル</span>
  <h1>AI <span class="neon">4コマ</span>漫画工房</h1>
  <p class="lead">5つの質問に答えるだけ。あなたのアイデアが、その場で4コマ漫画になって飛び出します！</p>

  <section id="screen-login" class="card hidden">
    <div class="step-label">スタッフ用</div>
    <div class="question">合言葉を入れてスタート</div>
    <input type="password" id="code" autocomplete="off" placeholder="合言葉">
    <div class="nav"><button class="btn btn-primary" id="login-btn">スタッフとして始める</button></div>
    <div class="nav"><button class="btn btn-ghost" id="login-template-btn">合言葉なしでテンプレート描画だけ使う</button></div>
    <div id="login-error" class="error hidden"></div>
    <p class="note">この画面はスタッフ用です。参加者のみなさんは合言葉なしでそのまま質問に答えられます。AI生成枠を使い切ったときは、テンプレート描画（AI生成ではありません）で完成できます。</p>
  </section>

  <section id="screen-quiz" class="card hidden">
    <div class="step-label" id="step-label"></div>
    <div class="progress"><div id="progress-bar"></div></div>
    <div class="question" id="question"></div>
    <div class="options" id="options"></div>
    <div class="free">
      <label for="free-input">自由に書いてもOK（名前・住所などの個人情報は入れないでね）</label>
      <input type="text" id="free-input" maxlength="60" placeholder="じぶんのアイデアを書く">
    </div>
    <div class="nav">
      <button class="btn btn-ghost" id="back-btn">もどる</button>
      <button class="btn btn-primary" id="next-btn">つぎへ</button>
    </div>
    <div id="quiz-error" class="error hidden"></div>
  </section>

  <section id="screen-gen" class="card hidden">
    <div class="gen">
      <div class="orb"><span>4</span></div>
      <div class="gen-msg" id="gen-msg">漫画を描いています…</div>
      <p class="gen-sub">AIが4つの場面を一気に描いています。<br>少しだけ待ってね（30秒ほどかかることがあります）</p>
    </div>
  </section>

  <section id="screen-result" class="card hidden">
    <div class="result-title">できあがり！</div>
    <div class="mode-label" id="mode-label"></div>
    <canvas id="comic" width="1200" height="1560"></canvas>
    <div class="nav">
      <button class="btn btn-cyan" id="save-btn">PNGで保存する</button>
      <button class="btn btn-primary" id="reset-btn">次の人へ（リセット）</button>
    </div>
    <div class="nav">
      <button class="btn btn-ghost" id="template-btn">テンプレート描画でも作る</button>
    </div>
    <p class="note">保存した画像はスマホやPCに残ります。印刷したいときはスタッフに声をかけてください。</p>
  </section>

  <section id="screen-fail" class="card hidden">
    <div class="question">AI生成がうまくいきませんでした</div>
    <p class="lead">通信や生成枠の都合かもしれません。テンプレート描画なら今すぐ完成できます。</p>
    <div id="fail-error" class="error hidden"></div>
    <div class="nav">
      <button class="btn btn-cyan" id="fail-template-btn">テンプレート描画で完成させる</button>
      <button class="btn btn-ghost" id="fail-retry-btn">もう一度AIで試す</button>
    </div>
    <p class="note">テンプレート描画はAI生成ではありません。アプリが用意した絵と文字で4コマに仕上げます。</p>
  </section>

  <footer>AI 4コマ漫画工房 体験会版<br>入力したアイデアは漫画の生成にだけ使われ、保存されません。</footer>
</main>
<script>
var QUESTIONS = [
  { label:"質問 1 / 5　主役", q:"主役はだれにする？", options:["勇敢なロボット","眠そうな白い毛玉キャラ","桜島を背負ったヒーロー","しゃべる猫の探偵"] },
  { label:"質問 2 / 5　始まり", q:"物語はどこから始まる？", options:["朝の鹿児島、桜島が光っている","不思議な未来の学校","海の底の小さな町","空を飛ぶ電車の中"] },
  { label:"質問 3 / 5　出来事", q:"何が起こる？", options:["空から巨大なプリンが降ってきた","大切な宝物が消えてしまった","町のみんなが踊り出した","謎の手紙が届いた"] },
  { label:"質問 4 / 5　展開", q:"どうやって乗り越える？", options:["友だちと力を合わせた","ひらめきの発明を使った","勇気を出して一歩踏み出した","笑いの力でみんなを笑顔にした"] },
  { label:"質問 5 / 5　オチ", q:"最後はどうなる？", options:["みんなで大笑いして終わった","実は夢だったけど宝物が残っていた","新しい友だちが増えた","明日も冒険が続く予感で終わった"] },
  { label:"最後に　絵柄", q:"どんな絵柄にする？", options:["アニメ風","絵本風","ポップアート風","映画風"], styles:["anime","storybook","pop","cinematic"] }
];
var answers = ["","","","",""];
var style = "anime";
var step = 0;
var lastMode = "ai";
var templateOnly = false;

function el(id){ return document.getElementById(id); }
function show(id){
  ["screen-login","screen-quiz","screen-gen","screen-result","screen-fail"].forEach(function(s){
    el(s).classList.toggle("hidden", s !== id);
  });
  window.scrollTo(0,0);
}

function renderStep(){
  var item = QUESTIONS[step];
  el("step-label").textContent = item.label;
  el("question").textContent = item.q;
  el("progress-bar").style.width = ((step+1)/QUESTIONS.length*100) + "%";
  el("quiz-error").classList.add("hidden");
  var box = el("options");
  box.innerHTML = "";
  var current = step < 5 ? answers[step] : null;
  item.options.forEach(function(opt, i){
    var b = document.createElement("button");
    b.className = "opt" + ((current === opt || (step===5 && style===item.styles[i])) ? " selected" : "");
    b.textContent = opt;
    b.onclick = function(){
      if (step < 5) { answers[step] = opt; el("free-input").value = ""; }
      else { style = item.styles[i]; }
      renderStep();
    };
    box.appendChild(b);
  });
  el("free-input").value = (step < 5 && current && item.options.indexOf(current) < 0) ? current : "";
  el("free-input").parentElement.style.display = step < 5 ? "" : "none";
  el("back-btn").style.visibility = step === 0 ? "hidden" : "visible";
  el("next-btn").textContent = step === QUESTIONS.length - 1 ? "漫画をつくる！" : "つぎへ";
}

el("next-btn").onclick = function(){
  if (step < 5) {
    var free = el("free-input").value.trim();
    if (free) answers[step] = free;
    if (!answers[step]) {
      var e = el("quiz-error");
      e.textContent = "どれか選ぶか、自由に書いてください。";
      e.classList.remove("hidden");
      return;
    }
  }
  if (step < QUESTIONS.length - 1) { step++; renderStep(); }
  else { generate(); }
};
el("back-btn").onclick = function(){ if (step > 0) { step--; renderStep(); } };

el("login-btn").onclick = function(){
  var code = el("code").value.trim();
  fetch("/api/login", { method:"POST", headers:{"Content-Type":"application/json","X-Koma-Client":"1"}, body: JSON.stringify({code:code}) })
    .then(function(r){ return r.json().then(function(d){ return {ok:r.ok, d:d}; }); })
    .then(function(res){
      if (!res.ok) throw new Error(res.d.error || "ログインできませんでした。");
      el("code").value = "";
      step = 0; renderStep(); show("screen-quiz");
    })
    .catch(function(err){
      var e = el("login-error");
      e.textContent = err.message;
      e.classList.remove("hidden");
    });
};

var genMessages = ["漫画を描いています…","主役を登場させています…","場面に色を塗っています…","オチを仕上げています…"];
var genTimer = null;
function generate(){
  if (templateOnly) { drawTemplateComic(); return; }
  show("screen-gen");
  var i = 0;
  el("gen-msg").textContent = genMessages[0];
  genTimer = setInterval(function(){ i = (i+1) % genMessages.length; el("gen-msg").textContent = genMessages[i]; }, 4000);
  fetch("/api/generate", { method:"POST", headers:{"Content-Type":"application/json","X-Koma-Client":"1"}, body: JSON.stringify({answers:answers, style:style}) })
    .then(function(r){ return r.json().then(function(d){ return {ok:r.ok, d:d}; }); })
    .then(function(res){
      clearInterval(genTimer);
      if (!res.ok) throw new Error(res.d.error || "生成に失敗しました。");
      drawAiComic(res.d.image);
    })
    .catch(function(err){
      clearInterval(genTimer);
      var e = el("fail-error");
      e.textContent = err.message;
      e.classList.remove("hidden");
      show("screen-fail");
    });
}

function captions(){ return [answers[1], answers[2], answers[3], answers[4]]; }

function wrapText(ctx, text, x, y, maxWidth, lineHeight, maxLines){
  var chars = text.split("");
  var line = "";
  var lines = [];
  for (var i=0;i<chars.length;i++){
    if (ctx.measureText(line + chars[i]).width > maxWidth && line) { lines.push(line); line = chars[i]; }
    else line += chars[i];
  }
  if (line) lines.push(line);
  lines = lines.slice(0, maxLines);
  lines.forEach(function(l, idx){ ctx.fillText(l, x, y + idx*lineHeight); });
  return lines.length;
}

function drawFrame(ctx, modeLabel){
  var W = 1200, H = 1560;
  ctx.fillStyle = "#0a0620"; ctx.fillRect(0,0,W,H);
  var grad = ctx.createLinearGradient(0,0,W,180);
  grad.addColorStop(0,"#ff2e88"); grad.addColorStop(.55,"#7c4dff"); grad.addColorStop(1,"#00b8d9");
  ctx.fillStyle = grad; ctx.fillRect(0,0,W,180);
  ctx.fillStyle = "#ffffff";
  ctx.font = "900 64px 'Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("AI 4コマ漫画工房", W/2, 82);
  ctx.font = "800 40px 'Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif";
  var title = "主役：" + answers[0];
  if (title.length > 24) title = title.slice(0,24) + "…";
  ctx.fillText(title, W/2, 142);
  ctx.font = "700 26px sans-serif";
  ctx.fillStyle = "#ffe600";
  ctx.fillText(modeLabel, W/2, H - 26);
  ctx.textAlign = "left";
}

var PANELS = [
  {x:40,y:210},{x:620,y:210},{x:40,y:860},{x:620,y:860}
];
var PANEL_W = 540, PANEL_H = 620, IMG_H = 470;

function drawCaption(ctx, i){
  var p = PANELS[i];
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(p.x, p.y + IMG_H, PANEL_W, PANEL_H - IMG_H);
  ctx.strokeStyle = "#111111"; ctx.lineWidth = 6;
  ctx.strokeRect(p.x, p.y, PANEL_W, PANEL_H);
  ctx.fillStyle = "#111111";
  ctx.font = "900 30px 'Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif";
  ctx.fillText((i+1) + "", p.x + 18, p.y + IMG_H + 44);
  ctx.font = "800 34px 'Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif";
  wrapText(ctx, captions()[i], p.x + 58, p.y + IMG_H + 46, PANEL_W - 76, 42, 2);
}

function drawAiComic(dataUrl){
  var img = new Image();
  img.onload = function(){
    var canvas = el("comic");
    var ctx = canvas.getContext("2d");
    drawFrame(ctx, "AI生成イラスト");
    var qw = img.width/2, qh = img.height/2;
    for (var i=0;i<4;i++){
      var sx = (i%2)*qw, sy = Math.floor(i/2)*qh;
      var p = PANELS[i];
      // 中央を切り抜いてパネルいっぱいに
      var scale = Math.max(PANEL_W/qw, IMG_H/qh);
      var dw = qw*scale, dh = qh*scale;
      ctx.save();
      ctx.beginPath(); ctx.rect(p.x, p.y, PANEL_W, IMG_H); ctx.clip();
      ctx.drawImage(img, sx, sy, qw, qh, p.x + (PANEL_W-dw)/2, p.y + (IMG_H-dh)/2, dw, dh);
      ctx.restore();
      drawCaption(ctx, i);
    }
    lastMode = "ai";
    el("mode-label").textContent = "AIが描いた4コマ漫画です";
    show("screen-result");
  };
  img.onerror = function(){
    el("fail-error").textContent = "画像の表示に失敗しました。";
    el("fail-error").classList.remove("hidden");
    show("screen-fail");
  };
  img.src = dataUrl;
}

function drawTemplateComic(){
  var canvas = el("comic");
  var ctx = canvas.getContext("2d");
  drawFrame(ctx, "テンプレート描画（AI生成ではありません）");
  var scenes = [
    ["#1a237e","#00b8d9","☀"],["#4a148c","#ff2e88","★"],
    ["#004d40","#00e676","♪"],["#bf360c","#ffe600","♥"]
  ];
  for (var i=0;i<4;i++){
    var p = PANELS[i];
    var g = ctx.createLinearGradient(p.x,p.y,p.x,p.y+IMG_H);
    g.addColorStop(0, scenes[i][0]); g.addColorStop(1, scenes[i][1]);
    ctx.fillStyle = g; ctx.fillRect(p.x,p.y,PANEL_W,IMG_H);
    // 星・光
    ctx.fillStyle = "rgba(255,255,255,.85)";
    for (var s=0;s<26;s++){
      var rx = p.x + ((s*173 + i*97) % PANEL_W);
      var ry = p.y + ((s*131 + i*57) % (IMG_H-120));
      ctx.beginPath(); ctx.arc(rx, ry, 3 + (s%3), 0, Math.PI*2); ctx.fill();
    }
    // 地面
    ctx.fillStyle = "rgba(0,0,0,.35)";
    ctx.beginPath(); ctx.ellipse(p.x+PANEL_W/2, p.y+IMG_H+40, PANEL_W*0.62, 110, 0, 0, Math.PI*2); ctx.fill();
    // 主役キャラ（毛玉）
    var cx = p.x + PANEL_W/2, cy = p.y + IMG_H - 190;
    ctx.fillStyle = "#ffffff";
    ctx.beginPath(); ctx.arc(cx, cy, 105, 0, Math.PI*2); ctx.fill();
    ctx.strokeStyle = "#111"; ctx.lineWidth = 5; ctx.stroke();
    // ほっぺ
    ctx.fillStyle = "#ffb3d1";
    ctx.beginPath(); ctx.arc(cx-58, cy+26, 22, 0, Math.PI*2); ctx.fill();
    ctx.beginPath(); ctx.arc(cx+58, cy+26, 22, 0, Math.PI*2); ctx.fill();
    // 目（眠そう）
    ctx.strokeStyle = "#111"; ctx.lineWidth = 7; ctx.lineCap = "round";
    ctx.beginPath(); ctx.arc(cx-36, cy-14, 17, Math.PI*0.15, Math.PI*0.85); ctx.stroke();
    ctx.beginPath(); ctx.arc(cx+36, cy-14, 17, Math.PI*0.15, Math.PI*0.85); ctx.stroke();
    // 口
    ctx.beginPath(); ctx.arc(cx, cy+30, 16, Math.PI*0.1, Math.PI*0.9); ctx.stroke();
    // 場面マーク
    ctx.font = "900 92px sans-serif";
    ctx.fillStyle = "#ffe600";
    ctx.strokeStyle = "#111"; ctx.lineWidth = 3;
    var mark = scenes[i][2];
    ctx.fillText(mark, p.x + PANEL_W - 118, p.y + 112);
    ctx.strokeText(mark, p.x + PANEL_W - 118, p.y + 112);
    drawCaption(ctx, i);
  }
  lastMode = "template";
  el("mode-label").textContent = "テンプレート描画で完成しました（AI生成ではありません）";
  show("screen-result");
}

el("save-btn").onclick = function(){
  var a = document.createElement("a");
  a.download = "ai-4koma-manga.png";
  a.href = el("comic").toDataURL("image/png");
  a.click();
};
el("reset-btn").onclick = function(){
  answers = ["","","","",""]; style = "anime"; step = 0;
  renderStep(); show("screen-quiz");
};
el("login-template-btn").onclick = function(){
  templateOnly = true; step = 0; renderStep(); show("screen-quiz");
};
el("template-btn").onclick = drawTemplateComic;
el("fail-template-btn").onclick = drawTemplateComic;
el("fail-retry-btn").onclick = generate;

function startQuiz(){ step = 0; renderStep(); show("screen-quiz"); }
var staffMode = new URLSearchParams(location.search).get("staff") === "1";
fetch("/api/session").then(function(r){ return r.json(); }).then(function(d){
  if (d.authenticated && (!staffMode || d.role === "staff")) { startQuiz(); return; }
  if (staffMode) { show("screen-login"); return; }
  // 参加者は合言葉なしで自動開始。失敗したらテンプレート予備へ。
  return fetch("/api/start", { method:"POST", headers:{"Content-Type":"application/json","X-Koma-Client":"1"}, body:"{}" })
    .then(function(r){ if (!r.ok) throw new Error("start failed"); startQuiz(); })
    .catch(function(){ templateOnly = true; startQuiz(); });
}).catch(function(){ templateOnly = true; startQuiz(); });
</script>
</body>
</html>`;
