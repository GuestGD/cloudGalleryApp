import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";
import { localUriKey } from "./localUri";

export interface AppSettings {
  vkToken: string;
  groupId: string;
  peerId: string;
  uploadedDir: string;
  moveAfterUpload: boolean;
}

export interface CloudDoc {
  msg_id: number;
  doc_key: string;
  owner_id: number;
  doc_id: number;
  title: string;
  size: number;
  ext: string;
  date: number;
  url: string;
  preview_url: string;
  text: string;
  tags_json: string;
  url_fetched_at: number;
  /** title в нижнем регистре — регистронезависимый поиск в SQL (кириллица тоже). */
  title_lc: string;
  /** text в нижнем регистре — регистронезависимый поиск в SQL. */
  text_lc: string;
  /** Размеры из preview документа VK; 0, если VK их не отдал (P-09). */
  width: number;
  height: number;
}

export interface CloudDocUrlUpdate {
  docKey: string;
  url: string;
  /** preview_url — перезаписываем только непустым, иначе оставляем старый. */
  previewUrl?: string;
  width?: number;
  height?: number;
}

export type CloudDocsSortMode = "newest" | "size" | "name";
export type CloudDocsSortField = "date" | "size" | "name";
export type CloudDocsSortDirection = "asc" | "desc";

export interface CloudDocsQuery {
  query?: string;
  tag?: string;
  sortField?: CloudDocsSortField;
  sortDir?: CloudDocsSortDirection;
  /** Оставлено для обратной совместимости; приоритет у sortField + sortDir. */
  sortMode?: CloudDocsSortMode;
}

export interface CloudDocsQueryResult {
  docs: CloudDoc[];
  /** Сколько всего строк подходит под фильтр. */
  totalCount: number;
  /** Суммарный размер найденных строк в байтах. */
  totalBytes: number;
}

export interface CloudTagCount {
  tag: string;
  count: number;
}

/**
 * Связь «локальный файл → документ в облаке», заполняется только в момент
 * реальной выгрузки. Именно она (а не совпадение имени/размера) определяет,
 * что файл действительно лежит в облаке и его локальную копию можно удалять.
 */
export interface UploadedLocalLink {
  local_path: string;
  size: number;
  mtime: number;
  doc_key: string;
  msg_id: number;
  verified_at: number;
}

/** Точная локальная копия скачанного из облака документа. */
export interface CloudDownloadRow {
  doc_key: string;
  local_uri: string;
  asset_id: string | null;
  file_name: string;
  downloaded_at: number;
}

export interface PendingChatRow {
  pkey: string;
  chat_key: string;
  attach: string;
  title: string;
  size: number;
  folder: string;
  random_id: number;
  doc_json: string;
}

const SECURE_VK_TOKEN_KEY = "vk_token";
/** Флаг: пользователь согласился, что файлы станут документами сообщества (S-06). */
const UPLOAD_PRIVACY_ACK_KEY = "uploadPrivacyAck";

const DEFAULT_SETTINGS: AppSettings = {
  vkToken: "",
  groupId: "",
  peerId: "",
  uploadedDir: "/storage/emulated/0/Pictures/vkUploaded",
  moveAfterUpload: true,
};

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    // Если открыть базу не удалось, кешированный промис навсегда остался бы
    // отклонённым и приложение пришлось бы переустанавливать (B-10).
    dbPromise = SQLite.openDatabaseAsync("vkcloud.db").catch((error) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

async function ensureColumn(
  db: SQLite.SQLiteDatabase,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const rows = await db.getAllAsync<{ name: string }>(
    `PRAGMA table_info(${table})`,
  );
  if (!rows.some((r) => r.name === column)) {
    await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function initDb(): Promise<void> {
  const db = await getDb();
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cloud_docs (
      msg_id INTEGER NOT NULL,
      doc_key TEXT PRIMARY KEY NOT NULL,
      owner_id INTEGER NOT NULL,
      doc_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      size INTEGER NOT NULL,
      ext TEXT NOT NULL,
      date INTEGER NOT NULL,
      url TEXT NOT NULL,
      preview_url TEXT NOT NULL,
      text TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      url_fetched_at INTEGER NOT NULL DEFAULT 0,
      title_lc TEXT NOT NULL DEFAULT '',
      text_lc TEXT NOT NULL DEFAULT '',
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_cloud_date ON cloud_docs(date DESC);
    CREATE INDEX IF NOT EXISTS idx_cloud_match ON cloud_docs(title, size);
    CREATE INDEX IF NOT EXISTS idx_cloud_msg ON cloud_docs(msg_id);
    CREATE INDEX IF NOT EXISTS idx_cloud_size ON cloud_docs(size);
    CREATE TABLE IF NOT EXISTS doc_tags (
      doc_key TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (doc_key, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_doc_tags_tag ON doc_tags(tag);
    CREATE TABLE IF NOT EXISTS pending_chat (
      pkey TEXT PRIMARY KEY NOT NULL,
      attach TEXT NOT NULL,
      title TEXT NOT NULL,
      size INTEGER NOT NULL,
      folder TEXT NOT NULL,
      chat_key TEXT NOT NULL DEFAULT '',
      random_id INTEGER NOT NULL DEFAULT 0,
      doc_json TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS local_cloud (
      local_path TEXT PRIMARY KEY NOT NULL,
      size INTEGER NOT NULL,
      mtime INTEGER NOT NULL,
      doc_key TEXT NOT NULL,
      msg_id INTEGER NOT NULL,
      verified_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_local_cloud_doc ON local_cloud(doc_key);
    CREATE TABLE IF NOT EXISTS cloud_downloads (
      doc_key TEXT PRIMARY KEY NOT NULL,
      local_uri TEXT NOT NULL,
      asset_id TEXT,
      file_name TEXT NOT NULL,
      downloaded_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cloud_downloads_name ON cloud_downloads(file_name);
  `);

  // Миграции для уже существующих баз.
  await ensureColumn(
    db,
    "cloud_docs",
    "url_fetched_at",
    "INTEGER NOT NULL DEFAULT 0",
  );
  await ensureColumn(db, "cloud_docs", "title_lc", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "cloud_docs", "text_lc", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "cloud_docs", "width", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "cloud_docs", "height", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "pending_chat", "chat_key", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "pending_chat", "random_id", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "pending_chat", "doc_json", "TEXT NOT NULL DEFAULT ''");

  await backfillCloudDocSearchColumns(db);
  await backfillDocTags(db);

  // Старые записи pending_chat не привязаны к диалогу: ключ был «имя|размер»,
  // поэтому их нельзя безопасно отправлять (могли уйти в чужой чат).
  await db.runAsync("DELETE FROM pending_chat WHERE chat_key = ''");
}

/**
 * SQLite lower() не знает про кириллицу, поэтому search-колонки заполняем
 * через .toLowerCase() в JS — один раз для уже существующих строк (P-04).
 */
async function backfillCloudDocSearchColumns(
  db: SQLite.SQLiteDatabase,
): Promise<void> {
  const rows = await db.getAllAsync<{
    doc_key: string;
    title: string;
    text: string;
  }>(
    `SELECT doc_key, title, text FROM cloud_docs
     WHERE (title_lc = '' AND title <> '') OR (text_lc = '' AND text <> '')`,
  );
  if (!rows.length) return;

  const statement = await db.prepareAsync(
    "UPDATE cloud_docs SET title_lc = ?, text_lc = ? WHERE doc_key = ?",
  );
  try {
    await db.withTransactionAsync(async () => {
      for (const row of rows) {
        await statement.executeAsync(
          String(row.title ?? "").toLowerCase(),
          String(row.text ?? "").toLowerCase(),
          row.doc_key,
        );
      }
    });
  } finally {
    await statement.finalizeAsync();
  }
}

/** Разовый перенос tags_json → doc_tags для базы, созданной до появления таблицы. */
async function backfillDocTags(db: SQLite.SQLiteDatabase): Promise<void> {
  const tagsRow = await db.getFirstAsync<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM doc_tags",
  );
  if (Number(tagsRow?.cnt ?? 0) > 0) return;

  // Берём только строки, где теги реально есть — иначе при пустых тегах
  // бэкфилл повторялся бы на каждом запуске, читая всю таблицу.
  const rows = await db.getAllAsync<{ doc_key: string; tags_json: string }>(
    "SELECT doc_key, tags_json FROM cloud_docs WHERE tags_json <> '' AND tags_json <> '[]'",
  );
  if (!rows.length) return;

  await db.withTransactionAsync(async () => {
    await insertDocTags(db, rows);
  });
}


export async function loadSettings(): Promise<AppSettings> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    "SELECT key, value FROM settings",
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));

  let secureToken = "";
  try {
    secureToken = (await SecureStore.getItemAsync(SECURE_VK_TOKEN_KEY)) ?? "";
  } catch (error) {
    if (__DEV__) {
      console.warn(
        "SecureStore.getItemAsync failed; returning empty token fallback:",
        error,
      );
    }
  }
  if (!secureToken) {
    // Автоматическая миграция: переносим старый токен из SQLite в SecureStore.
    const legacyToken = map.get("vkToken");
    if (legacyToken) {
      try {
        await SecureStore.setItemAsync(SECURE_VK_TOKEN_KEY, legacyToken);
        await db.runAsync("DELETE FROM settings WHERE key = 'vkToken'");
        secureToken = legacyToken;
      } catch (error) {
        if (__DEV__) {
          console.warn(
            "SecureStore.setItemAsync failed during legacy token migration; keeping SQLite copy:",
            error,
          );
        }
      }
    }
  }

  return {
    vkToken: secureToken ?? DEFAULT_SETTINGS.vkToken,
    groupId: map.get("groupId") ?? DEFAULT_SETTINGS.groupId,
    peerId: map.get("peerId") ?? DEFAULT_SETTINGS.peerId,
    uploadedDir: map.get("uploadedDir") ?? DEFAULT_SETTINGS.uploadedDir,
    moveAfterUpload: (map.get("moveAfterUpload") ?? "1") === "1",
  };
}

export async function saveSettings(s: AppSettings): Promise<void> {
  const db = await getDb();
  const previous = new Map(
    (
      await db.getAllAsync<{ key: string; value: string }>(
        "SELECT key, value FROM settings",
      )
    ).map((r) => [r.key, r.value]),
  );
  const nextGroupId = s.groupId.trim().replace(/\D/g, "");
  const nextPeerId = s.peerId.trim();
  const chatChanged =
    (previous.get("groupId") ?? "") !== nextGroupId ||
    (previous.get("peerId") ?? "") !== nextPeerId;

  const pairs: [string, string][] = [
    ["groupId", nextGroupId],
    ["peerId", nextPeerId],
    ["uploadedDir", s.uploadedDir.trim() || DEFAULT_SETTINGS.uploadedDir],
    ["moveAfterUpload", s.moveAfterUpload ? "1" : "0"],
  ];
  await db.withTransactionAsync(async () => {
    for (const [key, value] of pairs) {
      await db.runAsync(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
        key,
        value,
      );
    }
  });

  // При смене чата очередь недоотправленных вложений больше не принадлежит
  // текущему диалогу — её нельзя отправлять (иначе файлы уйдут не туда).
  // Связи local_cloud тоже относятся к документам старого чата: если их
  // оставить, вкладка «Устройство» сочтёт файлы выгруженными в новый чат.
  if (chatChanged) {
    await db.withTransactionAsync(async () => {
      await db.runAsync("DELETE FROM pending_chat");
      await db.runAsync("DELETE FROM local_cloud");
    });
  }

  // Токен хранится только в защищённом аппаратном хранилище, никогда в SQLite.
  const cleanToken = s.vkToken.trim();
  try {
    if (cleanToken) {
      await SecureStore.setItemAsync(SECURE_VK_TOKEN_KEY, cleanToken);
    } else {
      await SecureStore.deleteItemAsync(SECURE_VK_TOKEN_KEY);
    }
  } catch (error) {
    if (__DEV__) {
      console.warn("SecureStore write failed; token was not persisted:", error);
    }
  }
  // Очистка остатка старого ключа, если он ещё не был удалён при миграции.
  await db.runAsync("DELETE FROM settings WHERE key = 'vkToken'");
}

/**
 * Одноразовое предупреждение о том, что загруженные файлы становятся
 * документами сообщества ВК (S-06).
 */
export async function hasUploadPrivacyAck(): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM settings WHERE key = ?",
    UPLOAD_PRIVACY_ACK_KEY,
  );
  return row?.value === "1";
}

export async function setUploadPrivacyAck(): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
    UPLOAD_PRIVACY_ACK_KEY,
    "1",
  );
}

// ---------------------------------------------------------------------------
// Пачковые записи индекса облака (P-03).
// SQLite допускает ~999 параметров на запрос, поэтому пачка считается по
// числу колонок: 17 колонок × 50 строк = 850 параметров.
// ---------------------------------------------------------------------------

const CLOUD_DOC_COLUMNS =
  "msg_id, doc_key, owner_id, doc_id, title, size, ext, date, url, preview_url, text, tags_json, url_fetched_at, title_lc, text_lc, width, height";
const CLOUD_DOC_COLUMN_COUNT = 17;
const CLOUD_DOC_INSERT_CHUNK = 50;
const DOC_TAG_INSERT_CHUNK = 400;
const DOC_KEY_IN_CHUNK = 400;

type SqlParam = string | number;

function cloudDocParams(d: CloudDoc): SqlParam[] {
  return [
    Number(d.msg_id ?? 0),
    d.doc_key,
    Number(d.owner_id ?? 0),
    Number(d.doc_id ?? 0),
    String(d.title ?? ""),
    Number(d.size ?? 0),
    String(d.ext ?? ""),
    Number(d.date ?? 0),
    String(d.url ?? ""),
    String(d.preview_url ?? ""),
    String(d.text ?? ""),
    String(d.tags_json ?? "[]"),
    Number(d.url_fetched_at ?? 0),
    // Поиск идёт по SQL, а lower() в SQLite не понижает регистр кириллицы.
    String(d.title ?? "").toLowerCase(),
    String(d.text ?? "").toLowerCase(),
    Number(d.width ?? 0),
    Number(d.height ?? 0),
  ];
}

/** Мультистрочный INSERT OR REPLACE пачками вместо executeAsync в цикле (P-03). */
async function insertCloudDocsBatch(
  db: SQLite.SQLiteDatabase,
  docs: CloudDoc[],
): Promise<void> {
  for (let i = 0; i < docs.length; i += CLOUD_DOC_INSERT_CHUNK) {
    const chunk = docs.slice(i, i + CLOUD_DOC_INSERT_CHUNK);
    const rowSql = `(${new Array(CLOUD_DOC_COLUMN_COUNT).fill("?").join(", ")})`;
    const params: SqlParam[] = [];
    for (const d of chunk) params.push(...cloudDocParams(d));
    await db.runAsync(
      `INSERT OR REPLACE INTO cloud_docs (${CLOUD_DOC_COLUMNS}) VALUES ${chunk.map(() => rowSql).join(", ")}`,
      params,
    );
  }
}

function parseTagsJson(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is string => typeof t === "string" && !!t);
  } catch {
    return [];
  }
}

/** Удаляет теги указанных документов (пачками по лимиту параметров). */
async function deleteDocTagsForKeys(
  db: SQLite.SQLiteDatabase,
  docKeys: string[],
): Promise<void> {
  for (let i = 0; i < docKeys.length; i += DOC_KEY_IN_CHUNK) {
    const chunk = docKeys.slice(i, i + DOC_KEY_IN_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    await db.runAsync(
      `DELETE FROM doc_tags WHERE doc_key IN (${placeholders})`,
      chunk,
    );
  }
}

/** Раскладывает tags_json в таблицу doc_tags пачками (P-04). */
async function insertDocTags(
  db: SQLite.SQLiteDatabase,
  docs: { doc_key: string; tags_json: string }[],
): Promise<void> {
  const pairs: [string, string][] = [];
  for (const d of docs) {
    for (const tag of parseTagsJson(d.tags_json)) {
      pairs.push([d.doc_key, tag]);
    }
  }

  for (let i = 0; i < pairs.length; i += DOC_TAG_INSERT_CHUNK) {
    const chunk = pairs.slice(i, i + DOC_TAG_INSERT_CHUNK);
    const rowSql = "(?, ?)";
    const params: SqlParam[] = [];
    for (const [docKey, tag] of chunk) params.push(docKey, tag);
    await db.runAsync(
      `INSERT OR REPLACE INTO doc_tags (doc_key, tag) VALUES ${chunk.map(() => rowSql).join(", ")}`,
      params,
    );
  }
}

export async function replaceCloudDocs(docs: CloudDoc[]): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM cloud_docs");
    await db.runAsync("DELETE FROM doc_tags");
    if (!docs.length) {
      // Без документов облака связи local_cloud осиротели бы.
      await db.runAsync("DELETE FROM local_cloud");
      return;
    }
    await insertCloudDocsBatch(db, docs);
    await insertDocTags(db, docs);
    // Связи на удалённые из чата документы больше не подтверждают, что
    // локальная копия лежит в облаке, — иначе её разрешат удалить.
    await db.runAsync(
      "DELETE FROM local_cloud WHERE doc_key NOT IN (SELECT doc_key FROM cloud_docs)",
    );
  });
}

export async function upsertCloudDoc(d: CloudDoc): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await insertCloudDocsBatch(db, [d]);
    await deleteDocTagsForKeys(db, [d.doc_key]);
    await insertDocTags(db, [d]);
  });
}

export async function upsertCloudDocs(docs: CloudDoc[]): Promise<void> {
  if (!docs.length) return;
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await insertCloudDocsBatch(db, docs);
    // Теги обновляемых документов пересобираются из их tags_json.
    await deleteDocTagsForKeys(
      db,
      docs.map((d) => d.doc_key),
    );
    await insertDocTags(db, docs);
  });
}

export async function getMaxCloudMsgId(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ max_id: number }>(
    "SELECT COALESCE(MAX(msg_id), 0) AS max_id FROM cloud_docs",
  );
  return Number(row?.max_id ?? 0);
}

export async function getCloudDocs(): Promise<CloudDoc[]> {
  const db = await getDb();
  return db.getAllAsync<CloudDoc>(
    "SELECT * FROM cloud_docs ORDER BY msg_id DESC",
  );
}

export async function getCloudDocsTotalCount(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM cloud_docs",
  );
  return Number(row?.cnt ?? 0);
}

/** Топ тегов по числу документов — считается в SQL, без чтения всех строк (P-04). */
export async function getTopCloudTags(limit = 20): Promise<CloudTagCount[]> {
  const db = await getDb();
  const safeLimit = Math.max(1, Math.floor(limit));
  const rows = await db.getAllAsync<{ tag: string; count: number }>(
    "SELECT tag, COUNT(*) AS count FROM doc_tags GROUP BY tag ORDER BY count DESC, tag ASC LIMIT ?",
    safeLimit,
  );
  return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
}

/** Все теги облака с количеством документов, отсортированные по частоте и имени. */
export async function getAllCloudTags(): Promise<CloudTagCount[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ tag: string; count: number }>(
    "SELECT tag, COUNT(*) AS count FROM doc_tags GROUP BY tag ORDER BY count DESC, tag ASC",
  );
  return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
}

/** Экранирует спецсимволы LIKE, чтобы поиск по «%» и «_» был буквальным. */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * Разбирает строку поиска на отдельные токены (по пробелам).
 * Если теги введены слитно (например, `#jpg#y2024`), разбивает их по `#`.
 */
function splitSearchTokens(rawQuery: string): string[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const tokens: string[] = [];
  for (const part of q.split(/\s+/)) {
    if (!part) continue;
    if (part.startsWith("#") && (part.match(/#/g)?.length ?? 0) > 1) {
      const subTags = part.match(/#[a-zа-яё0-9_]+/gi);
      if (subTags && subTags.length > 0) {
        tokens.push(...subTags.map((t) => t.toLowerCase()));
        continue;
      }
    }
    tokens.push(part);
  }
  return Array.from(new Set(tokens));
}

/**
 * Фильтрация, сортировка и подсчёт в SQL (P-04): приложение не держит в
 * памяти все документы и не пересчитывает их на каждый символ поиска.
 */
export async function queryCloudDocs({
  query = "",
  tag = "",
  sortField,
  sortDir,
  sortMode = "newest",
}: CloudDocsQuery = {}): Promise<CloudDocsQueryResult> {
  const db = await getDb();
  const where: string[] = [];
  const params: SqlParam[] = [];

  const tokens = splitSearchTokens(query);
  for (const token of tokens) {
    if (token.startsWith("#") && token.length > 1) {
      // Если тег точно есть в doc_tags — ищем по индексу doc_tags, чтобы
      // #dir_foto не цеплял #dir_foto_archive. Пока тег не дописан
      // (в doc_tags нет точного совпадения), ищем по подстроке LIKE.
      const like = `%${escapeLikePattern(token)}%`;
      where.push(
        `(
          doc_key IN (SELECT doc_key FROM doc_tags WHERE tag = ?)
          OR (
            NOT EXISTS (SELECT 1 FROM doc_tags WHERE tag = ?)
            AND (title_lc LIKE ? ESCAPE '\\' OR text_lc LIKE ? ESCAPE '\\')
          )
        )`,
      );
      params.push(token, token, like, like);
    } else {
      const like = `%${escapeLikePattern(token)}%`;
      where.push("(title_lc LIKE ? ESCAPE '\\' OR text_lc LIKE ? ESCAPE '\\')");
      params.push(like, like);
    }
  }
  if (tag) {
    where.push("doc_key IN (SELECT doc_key FROM doc_tags WHERE tag = ?)");
    params.push(tag.toLowerCase());
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";

  const resolvedField: CloudDocsSortField =
    sortField ??
    (sortMode === "size"
      ? "size"
      : sortMode === "name"
        ? "name"
        : "date");
  const resolvedDir: CloudDocsSortDirection =
    sortDir ?? (resolvedField === "name" ? "asc" : "desc");

  let orderSql: string;
  if (resolvedField === "size") {
    orderSql =
      resolvedDir === "asc"
        ? "ORDER BY size ASC, msg_id ASC"
        : "ORDER BY size DESC, msg_id DESC";
  } else if (resolvedField === "name") {
    orderSql =
      resolvedDir === "desc"
        ? "ORDER BY title_lc DESC, msg_id DESC"
        : "ORDER BY title_lc ASC, msg_id DESC";
  } else {
    orderSql =
      resolvedDir === "asc"
        ? "ORDER BY date ASC, msg_id ASC"
        : "ORDER BY date DESC, msg_id DESC";
  }

  const docs = await db.getAllAsync<CloudDoc>(
    `SELECT * FROM cloud_docs${whereSql} ${orderSql}`,
    params,
  );
  const agg = await db.getFirstAsync<{ cnt: number; total: number }>(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total FROM cloud_docs${whereSql}`,
    params,
  );

  return {
    docs,
    totalCount: Number(agg?.cnt ?? 0),
    totalBytes: Number(agg?.total ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Связь «локальный файл → облачный документ» (B-01).
// Заполняется только при реальной выгрузке, поэтому по ней безопасно
// определять, что локальную копию можно удалять.
// ---------------------------------------------------------------------------

export async function getUploadedLocalMap(): Promise<
  Map<
    string,
    { size: number; mtime: number; docKey: string; msgId: number }
  >
> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    local_path: string;
    size: number;
    mtime: number;
    doc_key: string;
    msg_id: number;
  }>("SELECT local_path, size, mtime, doc_key, msg_id FROM local_cloud");
  const map = new Map<
    string,
    { size: number; mtime: number; docKey: string; msgId: number }
  >();
  for (const r of rows) {
    // Ключ всегда в каноническом (декодированном) виде: новый expo-file-system
    // отдаёт %-кодированные пути, а старая запись могла сохранить обычный.
    map.set(localUriKey(r.local_path), {
      size: Number(r.size),
      mtime: Number(r.mtime),
      docKey: r.doc_key,
      msgId: Number(r.msg_id),
    });
  }
  return map;
}

export async function saveLocalCloudLink(
  link: UploadedLocalLink,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO local_cloud
     (local_path, size, mtime, doc_key, msg_id, verified_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    localUriKey(link.local_path),
    link.size,
    link.mtime,
    link.doc_key,
    link.msg_id,
    link.verified_at,
  );
}

export async function removeLocalCloudLink(localPath: string): Promise<void> {
  const db = await getDb();
  const key = localUriKey(localPath);

  // Быстрый путь: строка уже сохранена в каноническом виде.
  const exact = await db.getAllAsync<{ local_path: string }>(
    "SELECT local_path FROM local_cloud WHERE local_path = ? OR local_path = ?",
    localPath,
    key,
  );
  if (exact.length) {
    for (const row of exact) {
      await db.runAsync(
        "DELETE FROM local_cloud WHERE local_path = ?",
        row.local_path,
      );
    }
    return;
  }

  // В базе могли остаться строки, сохранённые старой версией приложения в
  // другом кодировании (%20/кириллица). Удаляем все варианты одного файла,
  // иначе после переноса останется «призрачная» связь со старым путём.
  const rows = await db.getAllAsync<{ local_path: string }>(
    "SELECT local_path FROM local_cloud",
  );
  const targets = rows
    .filter((r) => localUriKey(r.local_path) === key)
    .map((r) => r.local_path);
  for (const target of targets) {
    await db.runAsync("DELETE FROM local_cloud WHERE local_path = ?", target);
  }
}

export interface DownloadedLocalRef {
  size: number;
  docKey: string;
  msgId: number;
  /** Фактическое имя файла в папке (может отличаться от названия документа). */
  fileName: string;
}

/**
 * Копии документов облака на устройстве (Pictures/vkCloud).
 *
 * Ключ — URI из cloud_downloads, но для медиа он приходит из MediaLibrary и
 * может не совпадать с file://-путём, который видит вкладка «Устройство»
 * (content:// или другой путь). Поэтому рядом отдаётся file_name — точное имя
 * файла на диске, по нему вызывающая сторона сопоставляет копию надёжно.
 */
export async function getDownloadedLocalMap(): Promise<
  Map<string, DownloadedLocalRef>
> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    local_uri: string;
    file_name: string;
    size: number | null;
    doc_key: string;
    msg_id: number | null;
  }>(
    `SELECT d.local_uri, d.file_name, c.size AS size, d.doc_key, c.msg_id AS msg_id
     FROM cloud_downloads d
     LEFT JOIN cloud_docs c ON c.doc_key = d.doc_key
     WHERE d.local_uri <> ''`,
  );
  const map = new Map<string, DownloadedLocalRef>();
  for (const r of rows) {
    // MediaStore отдаёт некодированные пути, новый expo-file-system — %-коди-
    // рованные. Ключ приводим к одному виду, иначе одна и та же копия
    // выглядит как два разных файла.
    map.set(localUriKey(r.local_uri), {
      size: Number(r.size ?? 0),
      docKey: r.doc_key,
      msgId: Number(r.msg_id ?? 0),
      fileName: String(r.file_name ?? ""),
    });
  }
  return map;
}

/**
 * Индекс облачных документов по паре «имя|размер» для файлов, которые уже
 * лежат в служебных папках (Pictures/vkUploaded, Pictures/vkCloud), но потеряли
 * запись local_cloud или cloud_downloads (старая версия приложения, смена чата,
 * переустановка).
 *
 * Дубликаты в облаке (один файл выгружен несколько раз) не мешают: для отметки
 * «файл есть в облаке» достаточно самого факта совпадения, поэтому из группы
 * берётся самый свежий документ. В память попадает по одной строке на пару.
 */
export async function getCloudDocNameIndex(): Promise<
  Map<string, { docKey: string; msgId: number }>
> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    doc_key: string;
    msg_id: number;
    title_lc: string;
    size: number;
  }>(
    `SELECT d.doc_key, d.msg_id, d.title_lc, d.size
     FROM cloud_docs d
     WHERE d.msg_id = (
       SELECT MAX(c.msg_id)
       FROM cloud_docs c
       WHERE c.title_lc = d.title_lc AND c.size = d.size
     )`,
  );

  const index = new Map<string, { docKey: string; msgId: number }>();
  for (const r of rows) {
    const key = `${String(r.title_lc ?? "").toLowerCase()}|${Number(r.size ?? 0)}`;
    index.set(key, {
      docKey: r.doc_key,
      msgId: Number(r.msg_id ?? 0),
    });
  }
  return index;
}

/**
 * Резервный индекс облака по размеру файла. Нужен копиям, чьё имя на диске не
 * совпадает с названием документа (например, фото скачано браузером под
 * сгенерированным именем, а в облаке лежит тот же файл под другим названием).
 *
 * Значение null — под размер подходят документы с РАЗНЫМИ именами, то есть
 * совпадение неоднозначно; в этом случае метку «есть в облаке» ставить нельзя.
 * Одинаковые имена с одним размером (повторная выгрузка) неоднозначности не
 * создают — это всё равно один и тот же файл.
 */
export async function getCloudDocSizeIndex(): Promise<
  Map<number, { docKey: string; msgId: number } | null>
> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    size: number;
    titles: number;
    doc_key: string;
    msg_id: number;
  }>(
    `SELECT c.size, c.doc_key, c.msg_id, g.titles
     FROM cloud_docs c
     JOIN (
       SELECT size,
              MAX(msg_id) AS max_id,
              COUNT(DISTINCT title_lc) AS titles
       FROM cloud_docs
       WHERE size > 0
       GROUP BY size
     ) g ON g.size = c.size AND g.max_id = c.msg_id`,
  );

  const index = new Map<number, { docKey: string; msgId: number } | null>();
  for (const r of rows) {
    const size = Number(r.size ?? 0);
    if (size <= 0) continue;
    index.set(
      size,
      Number(r.titles ?? 0) <= 1
        ? { docKey: r.doc_key, msgId: Number(r.msg_id ?? 0) }
        : null,
    );
  }
  return index;
}

// ---------------------------------------------------------------------------
// Точные локальные копии облачных документов (B-02).
// Имя файла — только для отображения; удаление идёт по asset.id/URI.
// ---------------------------------------------------------------------------

export async function getCloudDownload(
  docKey: string,
): Promise<CloudDownloadRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<CloudDownloadRow>(
    "SELECT * FROM cloud_downloads WHERE doc_key = ?",
    docKey,
  );
  return row ?? null;
}

export async function getCloudDownloadByUri(
  localUri: string,
): Promise<CloudDownloadRow | null> {
  const db = await getDb();
  const key = localUriKey(localUri);
  const row = await db.getFirstAsync<CloudDownloadRow>(
    "SELECT * FROM cloud_downloads WHERE local_uri = ? OR local_uri = ? LIMIT 1",
    localUri,
    key,
  );
  if (row) return row;

  // Старые записи могли сохранить путь в %-кодированном виде — сравниваем
  // канонические ключи, а не строки целиком.
  const rows = await db.getAllAsync<CloudDownloadRow>(
    "SELECT * FROM cloud_downloads",
  );
  return rows.find((r) => localUriKey(r.local_uri) === key) ?? null;
}

export async function getCloudDownloadByName(
  fileName: string,
): Promise<CloudDownloadRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<CloudDownloadRow>(
    "SELECT * FROM cloud_downloads WHERE lower(file_name) = lower(?) LIMIT 1",
    fileName,
  );
  return row ?? null;
}

export async function getCloudDownloads(): Promise<CloudDownloadRow[]> {
  const db = await getDb();
  return db.getAllAsync<CloudDownloadRow>("SELECT * FROM cloud_downloads");
}

export async function saveCloudDownload(row: CloudDownloadRow): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO cloud_downloads
     (doc_key, local_uri, asset_id, file_name, downloaded_at)
     VALUES (?, ?, ?, ?, ?)`,
    row.doc_key,
    localUriKey(row.local_uri),
    row.asset_id,
    row.file_name,
    row.downloaded_at,
  );
}

export async function removeCloudDownload(docKey: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM cloud_downloads WHERE doc_key = ?", docKey);
}

// ---------------------------------------------------------------------------
// Индекс облака
// ---------------------------------------------------------------------------

export async function removeCloudDocByDocKey(docKey: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM cloud_docs WHERE doc_key = ?", docKey);
    await db.runAsync("DELETE FROM doc_tags WHERE doc_key = ?", docKey);
    // Документа в облаке больше нет — связь с локальным файлом недействительна.
    await db.runAsync("DELETE FROM local_cloud WHERE doc_key = ?", docKey);
  });
}

export async function getCloudDocKeysByMsgId(msgId: number): Promise<string[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ doc_key: string }>(
    "SELECT doc_key FROM cloud_docs WHERE msg_id = ?",
    msgId,
  );
  return rows.map((r) => r.doc_key);
}

export async function countCloudDocsByMsgId(msgId: number): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM cloud_docs WHERE msg_id = ?",
    msgId,
  );
  return Number(row?.cnt ?? 0);
}

export async function updateCloudDocUrls(
  updates: CloudDocUrlUpdate[],
): Promise<void> {
  if (!updates.length) return;
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  const statement = await db.prepareAsync(
    `UPDATE cloud_docs
     SET url = ?,
         url_fetched_at = ?,
         preview_url = CASE WHEN ? <> '' THEN ? ELSE preview_url END,
         width = CASE WHEN ? > 0 THEN ? ELSE width END,
         height = CASE WHEN ? > 0 THEN ? ELSE height END
     WHERE doc_key = ?`,
  );
  try {
    await db.withTransactionAsync(async () => {
      for (const u of updates) {
        const preview = String(u.previewUrl ?? "");
        const width = Number(u.width ?? 0);
        const height = Number(u.height ?? 0);
        await statement.executeAsync(
          u.url,
          now,
          preview,
          preview,
          width,
          width,
          height,
          height,
          u.docKey,
        );
      }
    });
  } finally {
    await statement.finalizeAsync();
  }
}

/**
 * Документы, чья временная ссылка (url) не обновлялась дольше maxAgeSec.
 * Ссылки VK протухают, поэтому их нужно периодически освежать (B-06).
 */
export async function getStaleCloudDocs(maxAgeSec: number): Promise<CloudDoc[]> {
  const db = await getDb();
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeSec;
  // Без искусственного лимита: иначе в облаке > 500 файлов самые старые
  // никогда не дождутся обновления ссылок (хвост ORDER BY msg_id DESC).
  // refreshDocUrlsForMessages уже режет пачки по 100 id — ограничение не нужно.
  return db.getAllAsync<CloudDoc>(
    `SELECT * FROM cloud_docs
     WHERE (url_fetched_at <= ? AND url <> '')
        OR (preview_url = '' AND url <> '' AND ext IN ('jpg','jpeg','png','webp','heic','heif','gif'))
        OR (preview_url = '' AND url <> '' AND ext IN ('mp4','mov','mkv','avi','3gp','webm') AND url_fetched_at <= ?)
     ORDER BY msg_id DESC`,
    cutoff,
    cutoff,
  );
}

// ---------------------------------------------------------------------------
// Очередь недоотправленных вложений (B-04, B-08, B-09)
// ---------------------------------------------------------------------------

export async function getPendingChat(
  pkey: string,
): Promise<PendingChatRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<PendingChatRow>(
    "SELECT * FROM pending_chat WHERE pkey = ?",
    pkey,
  );
  return row ?? null;
}

export async function savePendingChat(row: PendingChatRow): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO pending_chat
     (pkey, attach, title, size, folder, chat_key, random_id, doc_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    row.pkey,
    row.attach,
    row.title,
    row.size,
    row.folder,
    row.chat_key,
    row.random_id,
    row.doc_json,
  );
}

export async function removePendingChat(pkey: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM pending_chat WHERE pkey = ?", pkey);
}

export async function clearPendingChat(): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM pending_chat");
}

/** random_id должен быть уникален среди недоотправленных сообщений. */
export async function isRandomIdPending(randomId: number): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM pending_chat WHERE random_id = ?",
    randomId,
  );
  return Number(row?.cnt ?? 0) > 0;
}

export async function clearCloudDocs(): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM cloud_docs");
    await db.runAsync("DELETE FROM doc_tags");
    // Индекса облака нет — привязки local_cloud к нему тоже недействительны.
    await db.runAsync("DELETE FROM local_cloud");
  });
}
