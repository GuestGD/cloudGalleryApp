import type { CloudDoc } from "./db";

const API_URL = "https://api.vk.com/method/";
const API_VERSION = "5.131";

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

  const json = await resp.json();
  if (json.error) {
    throw new Error(
      `${method}: ${json.error.error_msg} (${json.error.error_code})`,
    );
  }
  return json.response as T;
}

export async function detectPeerId(token: string): Promise<number> {
  const res = await vkCall<{ items: any[] }>(
    token,
    "messages.getConversations",
    { count: 20 },
  );
  const items = res.items ?? [];
  if (!items.length) {
    throw new Error("Диалогов не найдено. Напиши группе в ЛС.");
  }
  const userConv = items.find((i) => i.conversation?.peer?.type === "user");
  return (userConv ?? items[0]).conversation.peer.id;
}

function pickPreviewUrl(doc: any): string {
  const sizes: any[] = doc?.preview?.photo?.sizes ?? [];
  if (!sizes.length) return "";
  const preferred =
    sizes.find((s) => s.type === "x") ??
    sizes.find((s) => s.type === "m") ??
    sizes[sizes.length - 1];
  return preferred?.src ?? "";
}

function parseTags(text: string): string[] {
  const matches = text.match(/#[a-zA-Zа-яА-ЯёЁ0-9_]+/g);
  if (!matches) return [];
  return Array.from(new Set(matches.map((t) => t.toLowerCase())));
}

export async function syncCloudFromVk(
  token: string,
  peerId: number,
  onProgress?: (loaded: number, total: number) => void,
): Promise<CloudDoc[]> {
  const map = new Map<string, CloudDoc>();
  let offset = 0;

  while (true) {
    const res = await vkCall<{ count: number; items: any[] }>(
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
