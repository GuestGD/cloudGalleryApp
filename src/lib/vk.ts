import * as LegacyFS from "expo-file-system/legacy";
import type { CloudDoc } from "./db";

const API_URL = "https://api.vk.com/method/";
const API_VERSION = "5.131";

const PHOTO_EXTS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "gif",
]);
const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);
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

  const resp = await fetch(API_URL + method, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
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
}

export async function vkCallWithRetry<T = any>(
  token: string,
  method: string,
  params: Record<string, string | number> = {},
  maxRetries = 3,
): Promise<T> {
  let delay = 350;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await vkCall<T>(token, method, params);
    } catch (err) {
      if (err instanceof TooManyRequestsError && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, delay));
        delay *= 2;
        continue;
      }
      throw err;
    }
  }
  return await vkCall<T>(token, method, params);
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

export function pickPreviewUrl(doc: any): string {
  const sizes: any[] = doc?.preview?.photo?.sizes ?? [];
  if (!sizes.length) return "";
  const preferred =
    sizes.find((s) => s.type === "q") ??
    sizes.find((s) => s.type === "x") ??
    sizes.find((s) => s.type === "p") ??
    sizes.find((s) => s.type === "m") ??
    sizes[sizes.length - 1];
  const raw = String(preferred?.src ?? preferred?.url ?? "");
  return raw.startsWith("http://") ? raw.replace("http://", "https://") : raw;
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
  const extTag = rawExt.replace(/[^a-z0-9а-яё_]/gi, "");

  let typeTag = "#файл";
  if (VIDEO_EXTS.has(extTag)) typeTag = "#видео";
  else if (PHOTO_EXTS.has(extTag)) typeTag = "#фото";

  const tags: string[] = [typeTag];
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

export async function uploadFileToDocs(
  token: string,
  groupId: string,
  fileUri: string,
  title: string,
  onProgress?: (fraction: number) => void,
): Promise<any> {
  const cleanGroup = groupId.trim().replace("-", "");
  const upSrv = await vkCallWithRetry<{ upload_url: string }>(
    token,
    "docs.getWallUploadServer",
    { group_id: cleanGroup },
  );

  const task = LegacyFS.createUploadTask(
    upSrv.upload_url,
    fileUri,
    {
      httpMethod: "POST",
      uploadType: LegacyFS.FileSystemUploadType.MULTIPART,
      fieldName: "file",
    },
    (p) => {
      if (onProgress && p.totalBytesExpectedToSend > 0) {
        onProgress(Math.min(1, p.totalBytesSent / p.totalBytesExpectedToSend));
      }
    },
  );

  const uploadRes = await task.uploadAsync();
  if (!uploadRes || uploadRes.status < 200 || uploadRes.status >= 300) {
    throw new Error(
      `Ошибка загрузки файла (HTTP ${uploadRes?.status ?? "unknown"})`,
    );
  }

  let parsed: any;
  try {
    parsed = JSON.parse(uploadRes.body);
  } catch {
    throw new Error(`ВК вернул не JSON: ${uploadRes.body.slice(0, 160)}`);
  }

  if (!parsed?.file) {
    throw new Error(`upload error: ${JSON.stringify(parsed).slice(0, 180)}`);
  }

  const saved = await vkCallWithRetry<{ doc: any }>(token, "docs.save", {
    file: parsed.file,
    title,
  });
  return saved.doc;
}

export async function sendDocMessage(
  token: string,
  peerId: number,
  attachment: string,
  text: string,
  retries = 3,
): Promise<number> {
  let lastErr: any = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const msgId = await vkCall<number>(token, "messages.send", {
        peer_id: peerId,
        random_id: Math.floor(Math.random() * 2_000_000_000) + 1,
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

export function docToCloudDoc(doc: any, msgId: number, text: string): CloudDoc {
  return {
    msg_id: msgId,
    doc_key: `doc${doc.owner_id}_${doc.id}`,
    owner_id: Number(doc.owner_id),
    doc_id: Number(doc.id),
    title: doc.title ?? `doc_${doc.id}`,
    size: Number(doc.size ?? 0),
    ext: String(doc.ext ?? "").toLowerCase(),
    date: Number(doc.date ?? Math.floor(Date.now() / 1000)),
    url: doc.url ?? "",
    preview_url: pickPreviewUrl(doc),
    text,
    tags_json: JSON.stringify(parseTags(text)),
  };
}

export async function syncCloudFromVk(
  token: string,
  peerId: number,
  onProgress?: (loaded: number, total: number) => void,
): Promise<CloudDoc[]> {
  const map = new Map<string, CloudDoc>();
  let offset = 0;

  while (true) {
    const res = await vkCallWithRetry<{ count: number; items: any[] }>(
      token,
      "messages.getHistory",
      { peer_id: peerId, count: 200, offset },
    );

    const items = res.items ?? [];
    if (!items.length) break;

    for (const msg of items) {
      const text: string = msg.text ?? "";
      const tags = parseTags(text);
      const tagsJson = JSON.stringify(tags);

      for (const att of msg.attachments ?? []) {
        if (att.type !== "doc" || !att.doc) continue;
        const d = att.doc;
        const docKey = `doc${d.owner_id}_${d.id}`;
        if (!map.has(docKey)) {
          map.set(docKey, {
            msg_id: msg.id,
            doc_key: docKey,
            owner_id: d.owner_id,
            doc_id: d.id,
            title: d.title ?? `doc_${d.id}`,
            size: Number(d.size ?? 0),
            ext: String(d.ext ?? "").toLowerCase(),
            date: Number(d.date ?? msg.date ?? 0),
            url: d.url ?? "",
            preview_url: pickPreviewUrl(d),
            text,
            tags_json: tagsJson,
          });
        }
      }
    }

    offset += items.length;
    onProgress?.(Math.min(offset, res.count), res.count);
    if (offset >= res.count) break;
    await new Promise((r) => setTimeout(r, 250));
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
): Promise<CloudDoc[]> {
  const map = new Map<string, CloudDoc>();
  let offset = 0;
  let stop = false;

  while (!stop) {
    const res = await vkCallWithRetry<{ count: number; items: any[] }>(
      token,
      "messages.getHistory",
      { peer_id: peerId, count: 200, offset },
    );

    const items = res.items ?? [];
    if (!items.length) break;

    for (const msg of items) {
      if (msg.id <= sinceMsgId) {
        stop = true;
        break;
      }

      const text: string = msg.text ?? "";

      for (const att of msg.attachments ?? []) {
        if (att.type !== "doc" || !att.doc) continue;
        const d = att.doc;
        const docKey = `doc${d.owner_id}_${d.id}`;
        if (!map.has(docKey)) {
          map.set(docKey, docToCloudDoc(d, msg.id, text));
        }
      }
    }

    offset += items.length;
    onProgress?.(Math.min(offset, res.count), res.count);
    if (offset >= res.count) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  return Array.from(map.values());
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
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}
