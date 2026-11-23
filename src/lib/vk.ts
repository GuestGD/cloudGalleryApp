import * as LegacyFS from "expo-file-system/legacy";
import type { CloudDoc } from "./db";
import {
  ARCHIVE_EXTS,
  AUDIO_EXTS,
  DOC_EXTS,
  PHOTO_EXTS,
  VIDEO_EXTS,
} from "./fileKinds";

const API_URL = "https://api.vk.com/method/";
const API_VERSION = "5.131";

/** Максимальный размер документа ВК — 4 ГБ. */
export const MAX_VK_DOC_BYTES = 4 * 1024 * 1024 * 1024;
/** Таймаут одного запроса к VK API (S-07). */
const VK_FETCH_TIMEOUT_MS = 30_000;
/** Сколько ждём прогресса/ответа сервера при выгрузке файла (S-07). */
const UPLOAD_IDLE_TIMEOUT_MS = 120_000;
/** peer_id начиная с этого значения — это чат/беседа, а не пользователь. */
const PEER_ID_CHAT_THRESHOLD = 2_000_000_000;

const DATE_RE =
  /(?:^|[^\d])(20\d{2})[-_]?(0[1-9]|1[0-2])[-_]?(0[1-9]|[12]\d|3[01])(?=$|[^\d])/;

export class FloodControlError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "FloodControlError";
  }
}

export class TooManyRequestsError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "TooManyRequestsError";
  }
}

export class UploadCancelledError extends Error {
  constructor() {
    super("Выгрузка отменена");
    this.name = "UploadCancelledError";
  }
}

function encodeForm(params: Record<string, string | number>): string {
  return Object.entries(params)
    .map(
      ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
    )
    .join("&");
}

export async function vkCall<T = any>(
  token: string,
  method: string,
  params: Record<string, string | number> = {},
): Promise<T> {
  const body = encodeForm({
    ...params,
    access_token: token,
    v: API_VERSION,
  });

  // AbortController, а не AbortSignal.timeout: последний есть не во всех
  // сборках Hermes (S-07).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VK_FETCH_TIMEOUT_MS);

  try {
    const resp = await fetch(API_URL + method, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: controller.signal,
    });

    if (!resp.ok) {
      throw new Error("VK HTTP Error: " + resp.status);
    }

    const json = await resp.json();
    if (json.error) {
      const code = Number(json.error.error_code ?? 0);
      const msg = `${method}: ${json.error.error_msg} (${code})`;
      if (code === 9) {
        throw new FloodControlError(msg);
      }
      if (code === 6) {
        throw new TooManyRequestsError(msg);
      }
      throw new Error(msg);
    }
    return json.response as T;
  } catch (err: any) {
    if (err?.name === "AbortError") {
      throw new Error("Таймаут запроса к VK API");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function vkCallWithRetry<T = any>(
  token: string,
  method: string,
  params: Record<string, string | number> = {},
  maxRetries = 3,
): Promise<T> {
  // Ровно один запрос даже при maxRetries = 0 (B-13).
  const attempts = Math.max(1, Math.floor(maxRetries));
  let delay = 350;
  for (let attempt = 1; ; attempt++) {
    try {
      return await vkCall<T>(token, method, params);
    } catch (err) {
      // FloodControl (код 9) не ретраится: повтор только усугубит блокировку.
      // Too many requests (код 6) — ретраим с экспоненциальной паузой и
      // случайным jitter, чтобы параллельные запросы не били синхронно.
      if (err instanceof TooManyRequestsError && attempt < attempts) {
        const pause = delay + Math.floor(Math.random() * 250);
        await new Promise((r) => setTimeout(r, pause));
        delay *= 2;
        continue;
      }
      throw err;
    }
  }
}

/** VK отдаёт часть ссылок по http:// — на Android это блокируется (B-15). */
export function normalizeVkUrl(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  return value.replace(/^http:\/\//i, "https://");
}

export async function detectPeerId(token: string): Promise<number> {
  const res = await vkCall<{ items: any[] }>(
    token,
    "messages.getConversations",
    { count: 10, extended: 1 },
  );
  const items = res.items ?? [];
  if (!items.length) {
    throw new Error("Диалогов не найдено. Напиши любое сообщение в ЛС своей группы.");
  }

  // Ищем только персональные диалоги (user)
  const userConvs = items.filter((i) => i.conversation?.peer?.type === "user");

  if (!userConvs.length) {
    throw new Error(
      "Не найдено личных диалогов с группой. Напиши своей группе в ЛС со своей страницы.",
    );
  }

  // Если личный диалог ровно один — возвращаем его peer_id
  if (userConvs.length === 1) {
    return userConvs[0].conversation.peer.id;
  }

  // Если диалогов несколько — запрещаем случайный выбор в целях безопасности!
  const profiles: any[] = (res as any).profiles ?? [];
  const details = userConvs
    .slice(0, 3)
    .map((c) => {
      const pid = c.conversation.peer.id;
      const p = profiles.find((prof) => prof.id === pid);
      const name = p ? `${p.first_name} ${p.last_name}` : `ID ${pid}`;
      return `${name} (peer_id: ${pid})`;
    })
    .join("\n");

  throw new Error(
    `Внимание: найдено несколько собеседников!\nВо избежание отправки файлов посторонним укажи peer_id вручную:\n\n${details}`,
  );
}

/**
 * Отображаемое имя получателя (S-01): пользователь, беседа или сообщество.
 * Ошибка сети не должна блокировать сохранение настроек, поэтому при сбое
 * возвращается null — вызывающая сторона покажет нейтральную подпись.
 */
export async function fetchPeerLabel(
  token: string,
  peerId: number,
): Promise<string | null> {
  try {
    if (peerId > 0 && peerId < PEER_ID_CHAT_THRESHOLD) {
      const res = await vkCallWithRetry<any>(token, "users.get", {
        user_ids: peerId,
        fields: "screen_name",
      });
      const user = Array.isArray(res) ? res[0] : res?.items?.[0];
      if (!user) return null;
      const name = `${user.first_name ?? ""} ${user.last_name ?? ""}`.trim();
      if (name) return name;
      return user.screen_name ? `@${user.screen_name}` : null;
    }

    const res = await vkCallWithRetry<{
      items?: any[];
      profiles?: any[];
      groups?: any[];
    }>(token, "messages.getConversationsById", {
      peer_ids: peerId,
      extended: 1,
    });

    const conv = res.items?.[0];
    const title = String(conv?.chat_settings?.title ?? "").trim();
    if (title) return title;

    const groups: any[] = res.groups ?? [];
    const group = groups.find(
      (g) => PEER_ID_CHAT_THRESHOLD + Number(g.id) === peerId,
    );
    if (group?.name) return String(group.name);

    const profiles: any[] = res.profiles ?? [];
    const profile = profiles.find((p) => Number(p.id) === peerId);
    if (profile) {
      const name = `${profile.first_name ?? ""} ${profile.last_name ?? ""}`.trim();
      if (name) return name;
    }

    return null;
  } catch (error) {
    if (__DEV__) {
      console.warn("fetchPeerLabel failed:", error);
    }
    return null;
  }
}

export interface VkGroupInfo {
  id: number;
  name: string;
  screenName: string;
  /** Закрытая группа: документы сообщества не видны посторонним (S-06). */
  isClosed: boolean;
}

/**
 * Проверка токена и сообщества (S-06): groups.getById заодно подтверждает,
 * что токен валиден и у него есть доступ к этой группе.
 */
export async function fetchGroupInfo(
  token: string,
  groupId: string,
): Promise<VkGroupInfo> {
  const cleanGroup = String(groupId ?? "").trim().replace(/-/g, "");
  if (!cleanGroup) {
    throw new Error("GROUP_ID не указан");
  }

  const res = await vkCallWithRetry<any>(token, "groups.getById", {
    group_id: cleanGroup,
    fields: "is_closed",
  });

  // VK API 5.131 отвечает { groups: [...] }, старые версии — массивом.
  const raw = Array.isArray(res) ? res[0] : (res?.groups?.[0] ?? res);
  if (!raw || (!raw.id && !raw.name)) {
    throw new Error("Сообщество не найдено или токен не имеет к нему доступа");
  }

  return {
    id: Number(raw.id ?? cleanGroup),
    name: String(raw.name ?? cleanGroup),
    screenName: String(raw.screen_name ?? ""),
    isClosed: Number(raw.is_closed ?? 0) !== 0,
  };
}

export function pickPreviewUrl(doc: any): string {
  // Оставляем только размеры, у которых реально есть ссылка, иначе на
  // Android ссылка без src/url не откроется (B-15).
  const sizes: any[] = (doc?.preview?.photo?.sizes ?? []).filter(
    (s: any) => s && (s?.src || s?.url),
  );
  if (!sizes.length) return "";
  const preferred =
    sizes.find((s) => s.type === "q") ??
    sizes.find((s) => s.type === "x") ??
    sizes.find((s) => s.type === "p") ??
    sizes.find((s) => s.type === "m") ??
    sizes[sizes.length - 1];
  const raw = String(preferred?.src ?? preferred?.url ?? "");
  return normalizeVkUrl(raw);
}

/**
 * Информация о документе, полученная при пакетном освежении ссылок.
 */
export interface RefreshedDocInfo {
  url: string;
  previewUrl: string;
  width: number;
  height: number;
}

/**
 * Максимальные width/height из preview документа (P-09): размеры для «Свойств»
 * доступны сразу из синхронизации, без скачивания оригинала.
 */
export function pickDocDimensions(doc: any): {
  width: number;
  height: number;
} {
  let width = 0;
  let height = 0;

  const consider = (w: unknown, h: unknown) => {
    const pw = Number(w ?? 0);
    const ph = Number(h ?? 0);
    if (!Number.isFinite(pw) || !Number.isFinite(ph)) return;
    if (pw <= 0 || ph <= 0) return;
    if (pw * ph > width * height) {
      width = Math.round(pw);
      height = Math.round(ph);
    }
  };

  const sizes: any[] = doc?.preview?.photo?.sizes ?? [];
  for (const size of sizes) consider(size?.width, size?.height);

  const video = doc?.preview?.video;
  if (video) consider(video?.width, video?.height);

  return { width, height };
}

export function parseTags(text: string): string[] {
  const matches = text.match(/#[a-zA-Zа-яА-ЯёЁ0-9_]+/g);
  if (!matches) return [];
  return Array.from(new Set(matches.map((t) => t.toLowerCase())));
}

export function docToAttachment(doc: any): string {
  if (typeof doc === "string") return doc;
  let attach = `doc${doc.owner_id}_${doc.id}`;
  if (doc.access_key) attach += `_${doc.access_key}`;
  return attach;
}

export function docEternalUrl(docOrAttach: any): string | null {
  if (docOrAttach && typeof docOrAttach === "object") {
    return `https://vk.ru/doc${docOrAttach.owner_id}_${docOrAttach.id}`;
  }
  const m = String(docOrAttach ?? "").match(/doc(-?\d+_\d+)/);
  return m ? `https://vk.ru/doc${m[1]}` : null;
}

export function buildDocMessage(
  title: string,
  sizeBytes: number,
  ext = "",
  timestampSec = 0,
  folderPath?: string,
  docLink?: string | null,
): string {
  const rawExt = (
    ext || (title.includes(".") ? (title.split(".").pop() ?? "") : "")
  ).toLowerCase();
  const extTag = rawExt
    .replace(/[^a-z0-9а-яё_]/gi, "_")
    .replace(/^_+|_+$/g, "");

  let typeTag = "#файл";
  let categoryTag = "";
  if (VIDEO_EXTS.has(extTag)) {
    typeTag = "#видео";
  } else if (PHOTO_EXTS.has(extTag)) {
    typeTag = "#фото";
  } else if (ARCHIVE_EXTS.has(extTag)) {
    categoryTag = "#архив";
  } else if (DOC_EXTS.has(extTag)) {
    categoryTag = "#документ";
  } else if (AUDIO_EXTS.has(extTag)) {
    categoryTag = "#аудио";
  }

  const tags: string[] = [typeTag];
  if (categoryTag) tags.push(categoryTag);
  if (extTag) tags.push(`#${extTag}`);

  let year: string | null = null;
  let month: string | null = null;
  const dm = title.match(DATE_RE);
  if (dm) {
    year = dm[1];
    month = dm[2];
  } else if (timestampSec > 0) {
    const d = new Date(timestampSec * 1000);
    year = String(d.getFullYear());
    month = String(d.getMonth() + 1).padStart(2, "0");
  }

  if (year && month) {
    tags.push(`#y${year}`);
    tags.push(`#d${year}_${month}`);
  }

  if (sizeBytes >= 100 * 1024 * 1024) {
    tags.push("#heavy");
  }

  if (folderPath) {
    const clean = folderPath.replace(/\/+$/, "");
    const dirName = (clean.split("/").pop() ?? "").toLowerCase();
    const dirTag = dirName
      .replace(/[^a-z0-9а-яё_]+/gi, "_")
      .replace(/^_+|_+$/g, "");
    if (dirTag) tags.push(`#dir_${dirTag}`);
  }

  let msg = `${tags.join(" ")}\n${title} · ${formatBytes(sizeBytes)}`;
  if (typeTag === "#видео" && docLink) {
    msg += `\n▶️ Смотреть онлайн: ${docLink}`;
  }
  return msg;
}

const failedUploadServers = new Map<string, number>();

function uploadServerLabel(uploadUrl: string): string {
  try {
    const url = new URL(uploadUrl);
    return `${url.host}${url.pathname}`;
  } catch {
    return uploadUrl.split("?")[0];
  }
}

function isUploadServerBanned(label: string): boolean {
  const expiresAt = failedUploadServers.get(label);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    failedUploadServers.delete(label);
    return false;
  }
  return true;
}

function banUploadServer(label: string, ttlMs = 60_000): void {
  failedUploadServers.set(label, Date.now() + ttlMs);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function getFreshUploadServer(
  token: string,
  groupId: string,
): Promise<{ upload_url: string; serverLabel: string }> {
  const cleanGroup = groupId.trim().replace(/-/g, "");
  const params = { group_id: cleanGroup };

  let upSrv = await vkCallWithRetry<{ upload_url: string }>(
    token,
    "docs.getWallUploadServer",
    params,
  );
  let serverLabel = uploadServerLabel(upSrv.upload_url);

  let repolls = 0;
  while (isUploadServerBanned(serverLabel) && repolls < 3) {
    repolls++;
    if (__DEV__) {
      console.log(
        `[VKUpload] server is banned, re-polling ${repolls}/3 label="${serverLabel}"`,
      );
    }
    await sleep(400);
    upSrv = await vkCallWithRetry<{ upload_url: string }>(
      token,
      "docs.getWallUploadServer",
      params,
    );
    serverLabel = uploadServerLabel(upSrv.upload_url);
  }

  return { upload_url: upSrv.upload_url, serverLabel };
}

function isTransientUploadError(
  err: any,
  httpStatus: number | null,
): boolean {
  if (err instanceof FloodControlError) return false;
  const msg = String(err?.message ?? err ?? "").toLowerCase();
  if (msg.includes("flood")) return false;

  if (httpStatus === null) return true;
  if (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500)
    return true;
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 413)
    return false;
  return false;
}

class UploadAttemptError extends Error {
  readonly transient: boolean;
  readonly serverLabel: string | null;
  constructor(
    message: string,
    transient: boolean,
    serverLabel: string | null = null,
  ) {
    super(message);
    this.name = "UploadAttemptError";
    this.transient = transient;
    this.serverLabel = serverLabel;
  }
}

const MAX_UPLOAD_ATTEMPTS = 4;
const UPLOAD_BACKOFF_MS = [800, 1600, 2500];

export interface UploadFileOptions {
  onProgress?: (fraction: number) => void;
  shouldStop?: () => boolean;
  registerCancel?: (cancelFn: (() => Promise<void>) | null) => void;
}

export async function uploadFileToDocs(
  token: string,
  groupId: string,
  fileUri: string,
  title: string,
  onProgressOrOptions?: ((fraction: number) => void) | UploadFileOptions,
): Promise<any> {
  const opts: UploadFileOptions =
    typeof onProgressOrOptions === "function"
      ? { onProgress: onProgressOrOptions }
      : (onProgressOrOptions ?? {});
  const { onProgress, shouldStop, registerCancel } = opts;

  const startedAt = Date.now();
  if (__DEV__) {
    console.log(`[VKUpload] start title="${title}" uri="${fileUri}"`);
  }

  let lastErr: any = null;

  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    if (shouldStop?.()) throw new UploadCancelledError();
    if (__DEV__) {
      console.log(
        `[VKUpload] attempt=${attempt}/${MAX_UPLOAD_ATTEMPTS} title="${title}"`,
      );
    }

    try {

      const { upload_url, serverLabel } = await getFreshUploadServer(
        token,
        groupId,
      );

      if (__DEV__) {
        console.log(
          `[VKUpload] attempt=${attempt}/${MAX_UPLOAD_ATTEMPTS} server="${serverLabel}" title="${title}" t=${Date.now() - startedAt}ms`,
        );
      }

      // Watchdog (S-07): если VK перестал отдавать прогресс и uploadAsync не
      // завершился за 60 с, загрузка отменяется — иначе UI висит навсегда.
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let failUpload: ((err: Error) => void) | null = null;
      let finished = false;

      const stopWatchdog = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const armWatchdog = () => {
        // Поздний прогресс после завершения/отмены не должен оживлять таймер.
        if (finished) return;
        stopWatchdog();
        idleTimer = setTimeout(() => {
          idleTimer = null;
          failUpload?.(
            new Error("Таймаут загрузки файла в VK Docs: нет прогресса 60 секунд"),
          );
        }, UPLOAD_IDLE_TIMEOUT_MS);
      };

      let loggedTotalBytes = false;
      const task = LegacyFS.createUploadTask(
        upload_url,
        fileUri,
        {
          httpMethod: "POST",
          uploadType: LegacyFS.FileSystemUploadType.MULTIPART,
          fieldName: "file",
        },
        (p) => {
          armWatchdog();
          if (__DEV__ && !loggedTotalBytes && p.totalBytesExpectedToSend > 0) {
            loggedTotalBytes = true;
            console.log(
              `[VKUpload] attempt=${attempt}/${MAX_UPLOAD_ATTEMPTS} progress title="${title}" server="${serverLabel}" totalBytesExpectedToSend=${p.totalBytesExpectedToSend} t=${Date.now() - startedAt}ms`,
            );
          }
          if (onProgress && p.totalBytesExpectedToSend > 0) {
            onProgress(Math.min(1, p.totalBytesSent / p.totalBytesExpectedToSend));
          }
        },
      );

      const uploadOnce = () =>
        new Promise<Awaited<ReturnType<typeof task.uploadAsync>>>(
          (resolve, reject) => {
            let done = false;
            failUpload = (err: Error) => {
              if (done) return;
              done = true;
              finished = true;
              stopWatchdog();
              task.cancelAsync().catch(() => {});
              reject(err);
            };
            task.uploadAsync().then(
              (res) => {
                if (done) return;
                done = true;
                finished = true;
                stopWatchdog();
                resolve(res);
              },
              (err) => {
                if (done) return;
                done = true;
                finished = true;
                stopWatchdog();
                reject(err);
              },
            );
          },
        );

      const cancel = async () => {
        finished = true;
        stopWatchdog();
        failUpload?.(new UploadCancelledError());
        try {
          await task.cancelAsync();
        } catch {}
      };
      registerCancel?.(cancel);

      armWatchdog();
      let uploadRes: Awaited<ReturnType<typeof task.uploadAsync>>;
      try {
        uploadRes = await uploadOnce();
      } catch (err) {
        if (err instanceof UploadCancelledError || shouldStop?.()) {
          throw new UploadCancelledError();
        }
        if (__DEV__) {
          console.warn(
            `[VKUpload] attempt=${attempt}/${MAX_UPLOAD_ATTEMPTS} uploadTask error title="${title}" server="${serverLabel}" t=${Date.now() - startedAt}ms`,
            err,
          );
        }
        throw new UploadAttemptError(
          err instanceof Error ? err.message : String(err),
          true,
          serverLabel,
        );
      } finally {
        registerCancel?.(null);
        finished = true;
        stopWatchdog();
        failUpload = null;
      }

      if (__DEV__) {
        console.log(
          `[VKUpload] attempt=${attempt}/${MAX_UPLOAD_ATTEMPTS} response title="${title}" server="${serverLabel}" status=${uploadRes?.status} t=${Date.now() - startedAt}ms body=${String(uploadRes?.body ?? "").slice(0, 300)}`,
        );
      }

      if (!uploadRes || uploadRes.status < 200 || uploadRes.status >= 300) {
        const status = uploadRes?.status ?? null;
        throw new UploadAttemptError(
          `Ошибка загрузки файла (HTTP ${status ?? "unknown"})`,
          isTransientUploadError(undefined, status),
          serverLabel,
        );
      }

      let parsed: any;
      try {
        parsed = JSON.parse(uploadRes.body);
      } catch {
        throw new UploadAttemptError(
          `ВК вернул не JSON: ${uploadRes.body.slice(0, 160)}`,
          true,
          serverLabel,
        );
      }

      if (!parsed?.file) {
        const errMsg = JSON.stringify(parsed).slice(0, 300);
        const low = errMsg.toLowerCase();
        const isNoFile =
          low.includes("no_file_no_tmp_dir") || low.includes("no_file");
        const isFormatOrSize =
          /size|лимит|format|расшир|extension|unsupported|too large|тип|mime/i.test(
            errMsg,
          );
        // Ошибка аплоад-ноды до docs.save — ретраим, если это не явная
        // ошибка формата/лимита размера файла.
        throw new UploadAttemptError(
          `upload error: ${errMsg}`,
          isNoFile || !isFormatOrSize,
          serverLabel,
        );
      }

      const saved = await vkCallWithRetry<{ doc: any }>(token, "docs.save", {
        file: parsed.file,
        title,
      });
      if (__DEV__) {
        console.log(
          `[VKUpload] attempt=${attempt}/${MAX_UPLOAD_ATTEMPTS} saved title="${title}" doc=doc${saved?.doc?.owner_id}_${saved?.doc?.id} total=${Date.now() - startedAt}ms`,
        );
      }
      return saved.doc;
    } catch (err: any) {
      if (err instanceof UploadCancelledError || shouldStop?.()) {
        throw err instanceof UploadCancelledError
          ? err
          : new UploadCancelledError();
      }
      if (err?.transient && err.serverLabel) {
        banUploadServer(err.serverLabel, 60_000);
      }
      lastErr = err;
      if (__DEV__) {
        console.warn(
          `[VKUpload] attempt=${attempt}/${MAX_UPLOAD_ATTEMPTS} failed title="${title}" t=${Date.now() - startedAt}ms`,
          err,
        );
      }
      if (!err?.transient || attempt === MAX_UPLOAD_ATTEMPTS) {
        throw err;
      }
      onProgress?.(0);
      await sleep(UPLOAD_BACKOFF_MS[attempt - 1] ?? 2500);
    }
  }

  throw lastErr;
}

export async function sendDocMessage(
  token: string,
  peerId: number,
  attachment: string,
  text: string,
  randomId: number,
  retries = 3,
): Promise<number> {
  // random_id — механизм идемпотентности VK: при ретрае он ОБЯЗАН быть тем же,
  // иначе потерянный ответ превращается в дубль сообщения в чате.
  let lastErr: any = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const msgId = await vkCall<number>(token, "messages.send", {
        peer_id: peerId,
        random_id: randomId,
        message: text,
        attachment,
      });
      return Number(msgId);
    } catch (err: any) {
      if (err instanceof FloodControlError) throw err;
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
  throw lastErr;
}

/** random_id в VK — положительное 32-битное число (до 2^31 - 1). */
export function generateRandomId(): number {
  return Math.floor(Math.random() * 2_000_000_000) + 1;
}

export function docToCloudDoc(doc: any, msgId: number, text: string): CloudDoc {
  const title = String(doc.title ?? `doc_${doc.id}`);
  const body = String(text ?? "");
  const dims = pickDocDimensions(doc);
  return {
    msg_id: msgId,
    doc_key: `doc${doc.owner_id}_${doc.id}`,
    owner_id: Number(doc.owner_id),
    doc_id: Number(doc.id),
    title,
    size: Number(doc.size ?? 0),
    ext: String(doc.ext ?? "").toLowerCase(),
    date: Number(doc.date ?? Math.floor(Date.now() / 1000)),
    url: normalizeVkUrl(doc.url),
    preview_url: pickPreviewUrl(doc),
    text: body,
    tags_json: JSON.stringify(parseTags(body)),
    url_fetched_at: Math.floor(Date.now() / 1000),
    title_lc: title.toLowerCase(),
    text_lc: body.toLowerCase(),
    width: dims.width,
    height: dims.height,
  };
}

export class SyncCancelledError extends Error {
  constructor() {
    super("Синхронизация отменена");
    this.name = "SyncCancelledError";
  }
}

/** Сколько вызовов messages.getHistory уходит в одном execute (VK разрешает до 25). */
const HISTORY_EXECUTE_CALLS = 10;
/** Размер страницы истории; 10 × 200 = до 2000 сообщений за 1 HTTP-запрос. */
const HISTORY_PAGE_SIZE = 200;
/** Пауза между HTTP-запросами, чтобы не ловить VK flood control. */
const HISTORY_PAGE_DELAY_MS = 250;

interface VkHistoryPage {
  count?: number;
  items?: any[];
}

/** Код execute: несколько независимых страниц истории одним запросом (P-05). */
function buildHistoryExecuteCode(
  peerId: number,
  startOffset: number,
  calls: number,
): string {
  const parts: string[] = [];
  for (let i = 0; i < calls; i++) {
    const offset = startOffset + i * HISTORY_PAGE_SIZE;
    parts.push(
      `API.messages.getHistory({"peer_id":${peerId},"count":${HISTORY_PAGE_SIZE},"offset":${offset}})`,
    );
  }
  return `var r=[${parts.join(",")}];return r;`;
}

/**
 * Читает одну пачку страниц истории: через execute, а при ошибке скрипта —
 * одной обычной страницей messages.getHistory (P-05).
 */
async function fetchHistoryBatch(
  token: string,
  peerId: number,
  offset: number,
  calls: number,
): Promise<VkHistoryPage[]> {
  try {
    const res = await vkCallWithRetry<any>(token, "execute", {
      code: buildHistoryExecuteCode(peerId, offset, calls),
    });
    const pages: VkHistoryPage[] = Array.isArray(res) ? res : [res];
    if (!pages.length) throw new Error("execute вернул пустой ответ");
    return pages;
  } catch (error) {
    if (__DEV__) {
      console.warn(
        "VK execute недоступен, fallback на messages.getHistory:",
        error,
      );
    }
    const page = await vkCallWithRetry<VkHistoryPage>(
      token,
      "messages.getHistory",
      { peer_id: peerId, count: HISTORY_PAGE_SIZE, offset },
    );
    return [page];
  }
}

function collectDocsFromMessages(
  items: any[],
  map: Map<string, CloudDoc>,
  stopAtMsgId = 0,
): boolean {
  let reachedStop = false;
  for (const msg of items) {
    if (stopAtMsgId > 0 && Number(msg?.id ?? 0) <= stopAtMsgId) {
      reachedStop = true;
      break;
    }

    const text: string = msg?.text ?? "";
    for (const att of msg?.attachments ?? []) {
      if (att?.type !== "doc" || !att.doc) continue;
      const d = att.doc;
      const docKey = `doc${d.owner_id}_${d.id}`;
      if (map.has(docKey)) continue;
      const base = docToCloudDoc(d, msg.id, text);
      map.set(docKey, {
        ...base,
        // doc.date надёжнее даты сообщения, но и она бывает пустой.
        date: Number(d.date ?? msg.date ?? base.date),
      });
    }
  }
  return reachedStop;
}

export async function syncCloudFromVk(
  token: string,
  peerId: number,
  onProgress?: (loaded: number, total: number) => void,
  shouldStop?: () => boolean,
): Promise<CloudDoc[]> {
  const map = new Map<string, CloudDoc>();
  let offset = 0;
  let total = Number.POSITIVE_INFINITY;

  while (offset < total) {
    if (shouldStop?.()) throw new SyncCancelledError();

    const remainingPages = Number.isFinite(total)
      ? Math.max(1, Math.ceil((total - offset) / HISTORY_PAGE_SIZE))
      : HISTORY_EXECUTE_CALLS;
    const calls = Math.max(1, Math.min(HISTORY_EXECUTE_CALLS, remainingPages));

    const pages = await fetchHistoryBatch(token, peerId, offset, calls);
    if (shouldStop?.()) throw new SyncCancelledError();

    let added = 0;
    for (const page of pages) {
      const count = Number(page?.count ?? 0);
      if (count > 0) total = Math.min(total, count);
      const items = page?.items ?? [];
      if (!items.length) continue;
      added += items.length;
      collectDocsFromMessages(items, map);
    }

    if (!added) break;
    offset += added;
    onProgress?.(
      Math.min(offset, Number.isFinite(total) ? total : offset),
      Number.isFinite(total) ? total : offset,
    );
    if (offset >= total) break;
    await new Promise((r) => setTimeout(r, HISTORY_PAGE_DELAY_MS));
  }

  return Array.from(map.values());
}

/**
 * Инкрементальная синхронизация: забирает только сообщения новее sinceMsgId.
 * Как только на странице встречается сообщение с msg.id <= sinceMsgId — пагинация
 * прекращается, дальше в историю не идём.
 */
export async function syncCloudIncrementalFromVk(
  token: string,
  peerId: number,
  sinceMsgId: number,
  onProgress?: (loaded: number, total: number) => void,
  shouldStop?: () => boolean,
): Promise<CloudDoc[]> {
  const map = new Map<string, CloudDoc>();
  let offset = 0;

  while (true) {
    if (shouldStop?.()) throw new SyncCancelledError();

    const res = await vkCallWithRetry<VkHistoryPage>(
      token,
      "messages.getHistory",
      { peer_id: peerId, count: HISTORY_PAGE_SIZE, offset },
    );
    if (shouldStop?.()) throw new SyncCancelledError();

    const items = res.items ?? [];
    if (!items.length) break;

    if (collectDocsFromMessages(items, map, sinceMsgId)) break;

    offset += items.length;
    onProgress?.(Math.min(offset, Number(res.count ?? 0)), Number(res.count ?? 0));
    if (offset >= Number(res.count ?? 0)) break;
    await new Promise((r) => setTimeout(r, HISTORY_PAGE_DELAY_MS));
  }

  return Array.from(map.values());
}

/** Возвращает свежий объект документа из сообщения чата (B-06, B-09). */
export async function fetchDocFromMessage(
  token: string,
  peerId: number,
  msgId: number,
  attachment: string,
): Promise<any | null> {
  const match = String(attachment ?? "").match(/^doc(-?\d+)_(\d+)/);
  if (!match) return null;
  const docKey = `doc${match[1]}_${match[2]}`;
  try {
    const res = await vkCallWithRetry<{ items: any[] }>(
      token,
      "messages.getById",
      { message_ids: msgId, peer_id: peerId },
    );
    for (const msg of res.items ?? []) {
      for (const att of msg.attachments ?? []) {
        if (att.type !== "doc" || !att.doc) continue;
        if (`doc${att.doc.owner_id}_${att.doc.id}` === docKey) {
          return att.doc;
        }
      }
    }
  } catch {}
  return null;
}

/**
 * Освежает временную ссылку (url) документа через messages.getById (B-06).
 * Ссылки VK протухают, поэтому при HTTP 403/404 их нужно перезапрашивать.
 */
export async function refreshDocUrl(
  token: string,
  peerId: number,
  msgId: number,
  docKey: string,
): Promise<string | null> {
  if (!msgId) return null;
  try {
    const res = await vkCallWithRetry<{ items: any[] }>(
      token,
      "messages.getById",
      { message_ids: msgId, peer_id: peerId },
    );
    for (const msg of res.items ?? []) {
      for (const att of msg.attachments ?? []) {
        if (att.type !== "doc" || !att.doc) continue;
        if (`doc${att.doc.owner_id}_${att.doc.id}` !== docKey) continue;
        const url = normalizeVkUrl(att.doc.url);
        return url || null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Пакетное обновление ссылок сообщений (не более 100 id за вызов).
 * Возвращает doc_key → { url, previewUrl, width, height }.
 */
export async function refreshDocUrlsForMessages(
  token: string,
  peerId: number,
  msgIds: number[],
  onProgress?: (done: number, total: number) => void,
): Promise<Map<string, RefreshedDocInfo>> {
  const unique = Array.from(new Set(msgIds.filter((id) => id > 0)));
  const result = new Map<string, RefreshedDocInfo>();

  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    try {
      const res = await vkCallWithRetry<{ items: any[] }>(
        token,
        "messages.getById",
        { message_ids: chunk.join(","), peer_id: peerId },
      );
      for (const msg of res.items ?? []) {
        for (const att of msg.attachments ?? []) {
          if (att.type !== "doc" || !att.doc) continue;
          const key = `doc${att.doc.owner_id}_${att.doc.id}`;
          const url = normalizeVkUrl(att.doc.url);
          if (!url) continue;
          const dims = pickDocDimensions(att.doc);
          result.set(key, {
            url,
            previewUrl: pickPreviewUrl(att.doc),
            width: dims.width,
            height: dims.height,
          });
        }
      }
    } catch {
      // Одна неудачная пачка не должна ломать всю синхронизацию.
    }
    onProgress?.(Math.min(i + chunk.length, unique.length), unique.length);
    if (i + 100 < unique.length) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  return result;
}

export async function deleteChatMessage(
  token: string,
  msgId: number,
): Promise<void> {
  await vkCall(token, "messages.delete", {
    message_ids: msgId,
    delete_for_all: 1,
  });
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} КБ`;
  }
  return `${Math.max(0, Math.round(bytes))} Б`;
}
