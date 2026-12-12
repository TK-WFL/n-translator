// API本体。ローカル（server.mjs）と Cloudflare Workers（worker.js）の両方から使う。
// - Soniox の一時APIキーを発行（本物のキーはブラウザに渡さない）
// - Notion API を代理で呼ぶ（Notion API はブラウザから直接呼べないため）
import { isLanguage, language } from "../public/languages.js";
import { isPermanentSonioxError, sonioxErrorMessage } from "../public/soniox-errors.js";

const NOTION_VERSION = "2022-06-28";
const MAX_BODY_CHARS = 100_000; // API が受け取る本文の上限（1つの発言は数百文字）
const NOTION_TIMEOUT_MS = 15000; // Notion の1回の応答を待つ長さ
const DB_TITLE = "翻訳ログ";
// 翻訳ログの列。Notion 側で名前を変えられた列は書き込みを省く（止まらないように）
const COLUMNS = { date: "日時", minutes: "長さ（分）", count: "発言数" };

class HttpError extends Error {
  constructor(status, message, upstream) {
    super(message);
    this.status = status;
    this.upstream = upstream;
  }
}

// ページURLでもIDでも受け付ける。
// ? と # から後ろ（データベースのビューの ?v=、ブロックへのリンクの # など）の ID は使わない。
// ただし「サイドで開く」などで開いたページの URL は、開いているページの ID が ?p= に入る
// （データベースの URL では ?p= は開いている行なので、database: true のときは使わない）
export function extractNotionId(s = "", { database = false } = {}) {
  const [path, query = ""] = String(s).split("#")[0].split("?");
  const peek = database ? "" : new URLSearchParams(query).get("p") || "";
  return findNotionId(peek) || findNotionId(path);
}

function findNotionId(s) {
  const plain = [...s.matchAll(/[0-9a-f]{32}/gi)].pop();
  if (plain) return plain[0];
  const uuid = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return uuid ? uuid[0].replace(/-/g, "") : "";
}

// ブラウザから受け取った ID をそのまま URL に入れないよう形式を確かめる
function idParam(value, name) {
  const id = String(value || "");
  if (!/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(id)) {
    throw new HttpError(400, `${name} の形式が正しくありません`);
  }
  return id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- ブラウザに渡す ID の署名 ------------------------------------------------------
// このアプリが作ったページ・ブロックの ID だけに署名を付けて渡し、戻ってきたときに確かめる。
// アクセスキーを知っていても、ワークスペースのほかのページやブロックは書き換えられない。
// 署名には種類（会話のページ・ログの枠・表・発言・表の行）も含め、別の種類の ID としては使えないようにする
const encoder = new TextEncoder();
let signer = null; // { secret, key }

async function signature(env, id, kind) {
  const secret = `${env.ACCESS_KEY || ""}\n${env.NOTION_TOKEN || ""}`;
  if (signer?.secret !== secret) {
    const key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    signer = { secret, key };
  }
  const mac = await crypto.subtle.sign("HMAC", await signer.key, encoder.encode(`n-translator:${kind}:${id.replace(/-/g, "").toLowerCase()}`));
  return btoa(String.fromCharCode(...new Uint8Array(mac, 0, 16)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// 「ID.署名」の形にする
export async function signId(env, id, kind) {
  return id ? `${id}.${await signature(env, id, kind)}` : null;
}

// 「ID.署名」を確かめて ID を取り出す。kinds は受け付ける種類
async function signedParam(env, value, name, ...kinds) {
  const [id, sig = "", ...rest] = String(value || "").split(".");
  idParam(id, name);
  const expected = await Promise.all(kinds.map((kind) => signature(env, id, kind)));
  if (rest.length || !expected.some((s) => safeEqual(sig, s))) {
    throw new HttpError(403, `${name} はこのアプリが作ったものではありません（会話を終了して、新しく始めてください）`);
  }
  return id;
}

// ---- Notion ----------------------------------------------------------------
// レート制限（平均3リクエスト/秒）に合わせて直列化し、429/5xx は再試行する
let notionChain = Promise.resolve();
let lastNotionAt = 0;

function notion(env, method, path, body) {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      const wait = lastNotionAt + 350 - Date.now();
      if (wait > 0) await sleep(wait);
      lastNotionAt = Date.now();

      // 応答が返らないまま止まると、後ろに並んだ書き込みもすべて止まるので、打ち切る（1回だけやり直す）
      let res;
      try {
        res = await fetch((env.NOTION_API_BASE || "https://api.notion.com/v1") + path, {
          method,
          headers: {
            Authorization: `Bearer ${env.NOTION_TOKEN}`,
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(Number(env.NOTION_TIMEOUT_MS) || NOTION_TIMEOUT_MS),
        });
      } catch (e) {
        if (e.name !== "TimeoutError") throw e;
        if (attempt >= 1) throw new HttpError(504, "Notion から応答がありませんでした");
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;

      const retryable = res.status === 429 || res.status === 409 || res.status >= 500;
      if (!retryable || attempt >= 3) {
        throw new HttpError(502, `Notion ${res.status}: ${data.message || res.statusText}`, res.status);
      }
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(res.status === 429 && retryAfter ? retryAfter * 1000 : 500 * 2 ** attempt);
    }
  };
  const p = notionChain.then(run, run);
  notionChain = p.catch(() => {});
  return p;
}

// rich_text の1要素は2000文字まで
function richText(text, annotations = {}) {
  const parts = [];
  for (let i = 0; i < text.length; i += 2000) {
    parts.push({ type: "text", text: { content: text.slice(i, i + 2000) }, annotations });
  }
  return parts;
}

// ---- 翻訳ログのデータベース --------------------------------------------------
// 親ページの中の「翻訳ログ」を探し、なければ作る。見つけた結果は覚えておく
let dbCache = null; // { parent, id, props: { title, date, minutes, count } }
let dbPending = null;
let parentCache = null; // 自動で見つけた記録先のページ
let setupPending = null; // 動いている「Notionページを準備」

export function resetNotionCache() {
  dbCache = null;
  dbPending = null;
  parentCache = null;
}

// 記録先のページ。NOTION_PARENT_PAGE があればそれ、なければ Notion の接続（インテグレーション）を
// 追加したページを探す（接続はページを共有されたものしか見えないので、いちばん上のページが1つなら決まる）
async function parentPage(env) {
  const configured = extractNotionId(env.NOTION_PARENT_PAGE);
  if (configured) return configured;
  if (parentCache) return parentCache;
  // 個人のトークン（PAT）は本人が見られるページすべてが見えるので、自動では決めない
  const me = await notion(env, "GET", "/users/me");
  if (me.type !== "bot") {
    throw new HttpError(400, "NOTION_TOKEN が内部接続のトークンではないため、記録先を自動で決められません。NOTION_PARENT_PAGE に記録先のページの URL を設定してください");
  }
  // まず「翻訳ログ」のデータベースを探し、その親を記録先にする（会話の行が増えてもページを数えずに済む）
  const dbs = await notion(env, "POST", "/search", {
    query: DB_TITLE,
    filter: { property: "object", value: "database" },
    page_size: 100,
  });
  const logParents = new Set(
    (dbs.results || [])
      .filter((d) => d.parent?.type === "page_id" && d.title?.map((t) => t.plain_text).join("") === DB_TITLE)
      .map((d) => d.parent.page_id),
  );
  if (logParents.size === 1) return (parentCache = [...logParents][0]);
  // まだ翻訳ログがない（はじめて使う）ときは、接続が見えるページからいちばん上のページを探す
  const pages = [];
  let cursor = null;
  do {
    const res = await notion(env, "POST", "/search", {
      filter: { property: "object", value: "page" },
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    pages.push(...(res.results || []));
    cursor = res.has_more ? res.next_cursor : null;
  } while (cursor && pages.length < 500);
  if (cursor) {
    throw new HttpError(400, "接続が見えるページが多すぎて、記録先を自動で決められません。NOTION_PARENT_PAGE に記録先のページの URL を設定してください");
  }
  const ids = new Set(pages.map((p) => p.id));
  const top = pages.filter((p) => {
    const parent = p.parent || {};
    if (parent.type === "workspace") return true;
    if (parent.type === "page_id") return !ids.has(parent.page_id);
    return false; // データベースの行などは記録先にしない
  });
  if (top.length === 1) return (parentCache = top[0].id);
  if (!top.length) {
    throw new HttpError(400, "Notion の接続がどのページにも追加されていません。記録に使うページの「•••」→「接続」から追加してください");
  }
  throw new HttpError(400, `接続が追加されたページが${top.length}つあります。NOTION_PARENT_PAGE に記録先のページの URL を設定してください`);
}

async function listChildren(env, id) {
  const children = [];
  let cursor = null;
  do {
    const query = `?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await notion(env, "GET", `/blocks/${id}/children${query}`);
    children.push(...(res.results || []));
    cursor = res.has_more ? res.next_cursor : null;
  } while (cursor);
  return children;
}

async function findDatabase(env, parent) {
  const children = await listChildren(env, parent);
  return children.find((b) => b.type === "child_database" && b.child_database?.title === DB_TITLE)?.id || null;
}

async function createDatabase(env, parent) {
  const db = await notion(env, "POST", "/databases", {
    parent: { type: "page_id", page_id: parent },
    is_inline: true,
    icon: { type: "emoji", emoji: "🗂️" },
    title: richText(DB_TITLE),
    properties: {
      名前: { title: {} },
      [COLUMNS.date]: { date: {} },
      [COLUMNS.minutes]: { number: { format: "number" } },
      [COLUMNS.count]: { number: { format: "number" } },
      相手: { select: { options: [] } },
      要約: { rich_text: {} },
    },
  });
  return db.id;
}

// 書き込む列の名前を決める（タイトル列だけは名前が変わっていても種類で見つける）
async function describeDatabase(env, id) {
  const db = await notion(env, "GET", `/databases/${id}`);
  const entries = Object.entries(db.properties || {});
  const column = (name, type) => (entries.some(([key, p]) => key === name && p.type === type) ? name : null);
  return {
    title: entries.find(([, p]) => p.type === "title")?.[0] || "名前",
    date: column(COLUMNS.date, "date"),
    minutes: column(COLUMNS.minutes, "number"),
    count: column(COLUMNS.count, "number"),
  };
}

function logDatabase(env) {
  if (dbCache && (!env.NOTION_PARENT_PAGE || dbCache.parent === extractNotionId(env.NOTION_PARENT_PAGE))) {
    return Promise.resolve(dbCache);
  }
  dbPending ??= (async () => {
    const parent = await parentPage(env);
    const id =
      extractNotionId(env.NOTION_DATABASE, { database: true }) ||
      (await findDatabase(env, parent)) ||
      (await createDatabase(env, parent));
    dbCache = { parent, id, props: await describeDatabase(env, id) };
    return dbCache;
  })().finally(() => {
    dbPending = null;
  });
  return dbPending;
}

// 記録先のページを「すぐ使える状態」にする：説明と「翻訳をはじめる」ボタン（埋め込み）、翻訳ログのデータベース。
// すでにあるものは作らない（何度押しても増えない）
async function setupPage(env, origin) {
  const parent = await parentPage(env);
  const children = await listChildren(env, parent);
  const hasEmbed = children.some((b) => b.type === "embed" && String(b.embed?.url || "").startsWith(origin));
  // 翻訳ログを別の場所（NOTION_DATABASE）に置いているときは、記録先のページには作らず、使えるかどうかだけ確かめる
  const external = Boolean(extractNotionId(env.NOTION_DATABASE));
  const hasDatabase = children.some((b) => b.type === "child_database" && b.child_database?.title === DB_TITLE);
  if (!hasEmbed) {
    await notion(env, "PATCH", `/blocks/${parent}/children`, {
      children: [
        {
          object: "block",
          type: "callout",
          callout: {
            icon: { type: "emoji", emoji: "💡" },
            color: "gray_background",
            rich_text: richText(
              "下の「翻訳をはじめる」を押すと翻訳画面が開きます（iPhone では Safari で開きます）。会話は「翻訳ログ」に1行ずつ、話すそばから記録されます。会議中は会話のページをプロジェクターに映しておくと、参加者もリアルタイムで読めます。",
            ),
          },
        },
        { object: "block", type: "embed", embed: { url: `${origin}/` } },
      ],
    });
  }
  if (external || !hasDatabase) {
    dbCache = null;
    await logDatabase(env); // なければ作る（ページの一番下に追加される）。NOTION_DATABASE なら開けるか確かめる
  }
  return {
    pageUrl: `https://www.notion.so/${parent.replace(/-/g, "")}`,
    addedButton: !hasEmbed,
    addedDatabase: !external && !hasDatabase,
  };
}

async function createSession(env, { title, startedAt, me, partner }) {
  const create = async () => {
    const db = await logDatabase(env);
    const properties = { [db.props.title]: { title: richText(title) } };
    if (db.props.date && startedAt) properties[db.props.date] = { date: { start: startedAt } };
    if (db.props.count) properties[db.props.count] = { number: 0 };
    return notion(env, "POST", "/pages", {
      parent: { database_id: db.id },
      icon: { type: "emoji", emoji: "🗣️" },
      properties,
    });
  };
  let page;
  try {
    page = await create();
  } catch (e) {
    // データベースが削除・移動されていたら、探し直して1回だけやり直す
    if (e.upstream !== 404 && e.upstream !== 400) throw e;
    resetNotionCache();
    page = await create();
  }
  // ページの中身の枠（ログ／2列のタブ）。作れなくても会話の記録は止めない
  const layout = await buildLayout(env, page.id, { me, partner }).catch((e) => {
    console.error("[layout]", e.message);
    return {};
  });
  return {
    pageId: await signId(env, page.id, "page"),
    url: page.url,
    logId: await signId(env, layout.logId, "log"),
    tableId: await signId(env, layout.tableId, "table"),
  };
}

// ---- 会話ページの中身の枠 ------------------------------------------------------
// 「💬 ログ」タブ（発言ごとのコールアウト）と「📖 2列（対訳）」タブ（時刻｜日本語｜English の表）。
// タブを作れないときは、ログをページ直下に並べ、表は折りたためる見出しの中に置く
const paragraph = (text, extra = {}) => ({
  object: "block",
  type: "paragraph",
  paragraph: { rich_text: richText(text, { color: "gray" }), ...extra },
});

const tabLabel = (text, emoji, caption) => ({
  object: "block",
  type: "paragraph",
  paragraph: { rich_text: richText(text), icon: { type: "emoji", emoji }, children: [paragraph(caption)] },
});

// 旗は話された言語。自分の発言は灰色、相手の発言は青
const logCaption = (pair) =>
  `${language(pair.me).flag}／${language(pair.partner).flag} は話された言語。本文は話した言葉、灰色はその訳。背景が灰色は自分、青は相手の発言。`;
const TABLE_CAPTION = "発言ごとに1行。左右の列で原文と訳文を見比べられます。";

async function buildLayout(env, pageId, pair) {
  let logId = null;
  let tablePane;
  try {
    const tab = await notion(env, "PATCH", `/blocks/${pageId}/children`, {
      children: [
        {
          object: "block",
          type: "tab",
          tab: { children: [tabLabel("ログ", "💬", logCaption(pair)), tabLabel("2列（対訳）", "📖", TABLE_CAPTION)] },
        },
      ],
    });
    const panes = await notion(env, "GET", `/blocks/${tab.results[0].id}/children?page_size=10`);
    [logId, tablePane] = panes.results.map((b) => b.id);
  } catch (e) {
    if (e.upstream !== 400) throw e;
    const heading = await notion(env, "PATCH", `/blocks/${pageId}/children`, {
      children: [
        {
          object: "block",
          type: "heading_3",
          heading_3: { rich_text: richText("📖 2列（対訳）"), is_toggleable: true, children: [paragraph(TABLE_CAPTION)] },
        },
      ],
    });
    tablePane = heading.results[0].id;
  }
  const table = await notion(env, "PATCH", `/blocks/${tablePane}/children`, {
    children: [
      {
        object: "block",
        type: "table",
        table: {
          table_width: 3,
          has_column_header: true,
          has_row_header: false,
          children: [tableRow(["時刻", headerLabel(pair.me), headerLabel(pair.partner)])],
        },
      },
    ],
  });
  return { logId, tableId: table.results[0].id };
}

function tableRow(cells) {
  return { object: "block", type: "table_row", table_row: { cells: cells.map((text) => richText(text)) } };
}

const headerLabel = (code) => `${language(code).flag} ${language(code).name}`;

// 2列の表の1行：時刻（話された言語の旗つき）｜自分の言語｜相手の言語
function utteranceRow({ lang, orig, trans, time, primary }) {
  const [mine, theirs] = !lang || lang === primary ? [orig, trans] : [trans, orig];
  return tableRow([`${language(lang).flag} ${time}`, mine.trim(), theirs.trim()]);
}

async function updateSession(env, { pageId, minutes, count }) {
  const update = async () => {
    const db = await logDatabase(env);
    const properties = {};
    if (db.props.minutes && Number.isFinite(minutes)) properties[db.props.minutes] = { number: minutes };
    if (db.props.count && Number.isFinite(count)) properties[db.props.count] = { number: count };
    if (Object.keys(properties).length) await notion(env, "PATCH", `/pages/${pageId}`, { properties });
  };
  try {
    await update();
  } catch (e) {
    // 覚えたあとで列の名前が変えられていたら、列を読み直して1回だけやり直す
    if (e.upstream !== 400) throw e;
    resetNotionCache();
    await update();
  }
  return { ok: true };
}

// ---- 発言ブロック ------------------------------------------------------------
// 話した言葉を本文に、その訳を灰色で添える。
// アイコンは話された言語の旗、背景色は自分（primary の言語）の発言が灰色・相手の発言が青
function utteranceCallout({ lang, orig, trans, time, primary }, withIcon = true) {
  const rich_text = [...richText(`${time}  `, { color: "gray" }), ...richText(orig.trim() || "…")];
  if (trans.trim()) rich_text.push(...richText(`\n${trans.trim()}`, { color: "gray" }));
  const callout = { rich_text, color: !lang || lang === primary ? "gray_background" : "blue_background" };
  if (withIcon) callout.icon = { type: "emoji", emoji: language(lang).flag };
  return callout;
}

async function writeUtterance(env, { pageId, blockId, tableId, rowId, ...u }) {
  const send = (withIcon) => {
    const callout = utteranceCallout(u, withIcon);
    return blockId
      ? notion(env, "PATCH", `/blocks/${blockId}`, { callout })
      : notion(env, "PATCH", `/blocks/${pageId}/children`, { children: [{ object: "block", type: "callout", callout }] });
  };
  let data;
  try {
    data = await send(true);
  } catch (e) {
    // 絵文字アイコンが弾かれた場合はアイコンなしで再送
    if (e.upstream !== 400) throw e;
    data = await send(false);
  }
  return {
    blockId: await signId(env, blockId || data.results?.[0]?.id, "block"),
    rowId: await signId(env, await writeRow(env, { tableId, rowId, ...u }), "row"),
  };
}

// 2列の表への書き込み。失敗してもログの記録は止めない（次の更新のときにやり直す）
async function writeRow(env, { tableId, rowId, ...u }) {
  if (!tableId && !rowId) return null;
  try {
    const row = utteranceRow(u);
    if (rowId) {
      await notion(env, "PATCH", `/blocks/${rowId}`, { table_row: row.table_row });
      return rowId;
    }
    const data = await notion(env, "PATCH", `/blocks/${tableId}/children`, { children: [row] });
    return data.results?.[0]?.id ?? null;
  } catch (e) {
    console.error("[table row]", e.message);
    return rowId ?? null;
  }
}

// ---- ルーティング ----------------------------------------------------------
// 記録先のページは NOTION_PARENT_PAGE がなくても自動で探すので、トークンさえあれば使える
const notionReady = (env) => Boolean(env.NOTION_TOKEN);

function requireNotion(env) {
  if (!notionReady(env)) throw new HttpError(400, "Notion が未設定です");
}

const routes = {
  "GET /api/config": async (env) => ({
    soniox: Boolean(env.SONIOX_API_KEY),
    notion: notionReady(env),
  }),

  "POST /api/soniox-key": async (env) => {
    if (!env.SONIOX_API_KEY) throw new HttpError(400, "SONIOX_API_KEY が設定されていません");
    const res = await fetch("https://api.soniox.com/v1/auth/temporary-api-key", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.SONIOX_API_KEY}`, "Content-Type": "application/json" },
      // 使い捨て・有効60秒。ブラウザは受け取ってすぐ1回だけ接続に使う。
      // 1回の接続は最長3時間（それを超える会議は、切れたあと新しいキーでつなぎ直す）
      body: JSON.stringify({
        usage_type: "transcribe_websocket",
        expires_in_seconds: 60,
        single_use: true,
        max_session_duration_seconds: 3 * 60 * 60,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data.message || res.statusText;
      // キーの誤り・残高不足など、つなぎ直しても直らないものは 424 で返し、画面ですぐ止める（5xx などはつなぎ直す）
      if (isPermanentSonioxError(res.status)) throw new HttpError(424, sonioxErrorMessage(res.status, detail), res.status);
      throw new HttpError(502, `Soniox ${res.status}: ${detail}`, res.status);
    }
    return { api_key: data.api_key };
  },

  // 翻訳ログに1行（=1回の会話）を追加する
  "POST /api/notion/session": async (env, body) => {
    requireNotion(env);
    return createSession(env, {
      title: String(body.title || DB_TITLE),
      startedAt: typeof body.startedAt === "string" ? body.startedAt : undefined,
      me: isLanguage(body.me) ? body.me : "ja",
      partner: isLanguage(body.partner) ? body.partner : "en",
    });
  },

  // 一時停止・終了のときに長さと発言数を書き込む
  "POST /api/notion/session/update": async (env, body) => {
    requireNotion(env);
    return updateSession(env, {
      pageId: await signedParam(env, body.pageId, "pageId", "page"),
      minutes: Number(body.minutes),
      count: Number(body.count),
    });
  },

  "POST /api/notion/utterance": async (env, body) => {
    requireNotion(env);
    return writeUtterance(env, {
      // 発言を書く先は、ログの枠（なければ会話のページ直下）
      pageId: await signedParam(env, body.pageId, "pageId", "log", "page"),
      blockId: body.blockId ? await signedParam(env, body.blockId, "blockId", "block") : undefined,
      tableId: body.tableId ? await signedParam(env, body.tableId, "tableId", "table") : undefined,
      rowId: body.rowId ? await signedParam(env, body.rowId, "rowId", "row") : undefined,
      lang: isLanguage(body.lang) ? body.lang : null,
      orig: String(body.orig || ""),
      trans: String(body.trans || ""),
      time: String(body.time || ""),
      primary: isLanguage(body.primary) ? body.primary : "ja",
    });
  },

  // 記録先のページに、説明・「翻訳をはじめる」ボタン・翻訳ログをまとめて用意する
  "POST /api/notion/setup": async (env, body, { origin }) => {
    requireNotion(env);
    // 続けて2回押されても、説明とボタンを2つ作らない（動いている1回分の結果を返す）
    setupPending ??= setupPage(env, origin).finally(() => {
      setupPending = null;
    });
    return setupPending;
  },
};

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

// 秘密の値どうしの比較。長さの違いも処理時間に出ないよう、ハッシュにしてから比べる
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", encoder.encode(v))));
  return safeEqual(String.fromCharCode(...new Uint8Array(x)), String.fromCharCode(...new Uint8Array(y)));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// /api/* 以外は null を返す（静的ファイルは呼び出し側が配信する）
export async function handleApi(request, env, { allowedOrigins }) {
  const { pathname, origin: selfOrigin } = new URL(request.url);
  if (!pathname.startsWith("/api/")) return null;

  const route = routes[`${request.method} ${pathname}`];
  if (!route) return json(404, { error: "not found" });

  // 他サイトからこのAPIを叩かれないようにする
  const origin = request.headers.get("origin");
  if (origin && !allowedOrigins.includes(origin)) return json(403, { error: "forbidden origin" });
  if (env.ACCESS_KEY && !(await sameSecret(request.headers.get("x-access-key") || "", env.ACCESS_KEY))) {
    return json(401, { error: "アクセスキーがないか、違います" });
  }
  if (request.method === "POST" && !(request.headers.get("content-type") || "").startsWith("application/json")) {
    return json(415, { error: "application/json only" });
  }

  try {
    // 本文がオブジェクトでないとき（null・配列・文字列）は空として扱う
    const text = request.method === "POST" ? await request.text() : "";
    if (text.length > MAX_BODY_CHARS) throw new HttpError(413, "送られた内容が大きすぎます");
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    return json(200, await route(env, body, { origin: selfOrigin }));
  } catch (e) {
    console.error(`[${request.method} ${pathname}]`, e.message);
    return json(e.status || 500, { error: e.message });
  }
}
