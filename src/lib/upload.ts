import * as LegacyFS from "expo-file-system/legacy";
import { Alert } from "react-native";
import { createMutex } from "./concurrency";
import {
  type AppSettings,
  getPendingChat,
  hasUploadPrivacyAck,
  isRandomIdPending,
  removePendingChat,
  saveLocalCloudLink,
  savePendingChat,
  setUploadPrivacyAck,
  upsertCloudDoc,
} from "./db";
import { localUriKey } from "./localUri";
import { ensureVideoThumbnailForLocalFile } from "./videoThumbnail";
import { PHOTO_EXTS, VIDEO_EXTS } from "./fileKinds";
import {
  buildDocMessage,
  docEternalUrl,
  docToAttachment,
  docToCloudDoc,
  fetchDocFromMessage,
  generateRandomId,
  MAX_VK_DOC_BYTES,
  sendDocMessage,
  UploadCancelledError,
  uploadFileToDocs,
} from "./vk";

// Сериализует отправку документов в чат ВК: без гонок и с паузой между сообщениями.
const chatMutex = createMutex();

/**
 * Единый реестр активных выгрузок в облако. Ключ — канонический локальный
 * URI файла (localUriKey), значение — прогресс 0..1. Позволяет плиткам и
 * экранам судить, идёт ли выгрузка конкретного файла прямо сейчас, и
 * показывать индикатор с блокировкой открытия плитки.
 */
const activeUploads = new Map<string, number>();
const cancelledUploadKeys = new Set<string>();
const activeUploadCancelFns = new Map<string, () => Promise<void>>();
const progressListeners = new Set<() => void>();
type UploadFinishListener = (info: {
  uri: string;
  ok: boolean;
  cancelled?: boolean;
  error?: unknown;
}) => void | Promise<void>;
const finishListeners = new Set<UploadFinishListener>();
// Промисы выгрузок в полёте по ключу — защита от повторного запуска одного файла.
const inFlightUploads = new Map<string, Promise<UploadLocalItemResult>>();

export function isLocalUploadCancelled(uri: string): boolean {
  const key = localUriKey(uri);
  return key ? cancelledUploadKeys.has(key) : false;
}

/**
 * Отменяет выгрузку конкретного файла: сразу прерывает HTTP-задачу, если она
 * идёт, либо снимает файл из очереди, если он ещё не стартовал в пуле.
 */
export async function cancelLocalUpload(uri: string): Promise<void> {
  const key = localUriKey(uri);
  if (!key) return;
  cancelledUploadKeys.add(key);
  const cancelFn = activeUploadCancelFns.get(key);
  if (cancelFn) {
    await cancelFn();
  } else if (!inFlightUploads.has(key) && activeUploads.delete(key)) {
    progressListeners.forEach((cb) => cb());
  }
}

/** Проверяет, идёт ли прямо сейчас выгрузка файла по URI. */
export function isLocalUriUploading(uri: string): boolean {
  return activeUploads.has(localUriKey(uri));
}

/** Возвращает копию карты активных выгрузок (ключ → прогресс 0..1). */
export function getActiveUploadsMap(): Map<string, number> {
  return new Map(activeUploads);
}

/** Помечает URI как начинающие выгрузку (прогресс 0) и уведомляет подписчиков. */
export function markLocalUrisUploading(uris: string[]): void {
  let changed = false;
  for (const uri of uris) {
    const key = localUriKey(uri);
    cancelledUploadKeys.delete(key);
    if (!key || activeUploads.has(key)) continue;
    activeUploads.set(key, 0);
    changed = true;
  }
  if (changed) progressListeners.forEach((cb) => cb());
}

/** Снимает отметку выгрузки с URI (например, после «Стоп» в пакетной выгрузке). */
export function clearLocalUrisUploading(uris: string[]): void {
  let changed = false;
  for (const uri of uris) {
    const key = localUriKey(uri);
    if (!key) continue;
    if (activeUploads.delete(key)) changed = true;
    cancelledUploadKeys.delete(key);
    activeUploadCancelFns.delete(key);
  }
  if (changed) progressListeners.forEach((cb) => cb());
}

/**
 * Подписывает на обновления реестра и на завершение выгрузок.
 * Возвращает функцию отписки.
 */
export function subscribeActiveUploads(
  onUpdate: () => void,
  onFinish?: UploadFinishListener,
): () => void {
  progressListeners.add(onUpdate);
  if (onFinish) finishListeners.add(onFinish);
  return () => {
    progressListeners.delete(onUpdate);
    if (onFinish) finishListeners.delete(onFinish);
  };
}

/**
 * Запускает выгрузку одного файла в фоне: помечает ключ в реестре
 * синхронно (плитка блокируется мгновенно), продолжает выгрузку после
 * размонтирования вызывающего экрана, и в завершении чистит реестр и
 * извещает подписчиков. Если файл уже грузится — возвращает существующий промис без дубля.
 */
export async function startBackgroundLocalUpload(
  item: UploadLocalItemInput,
  settings: AppSettings,
): Promise<UploadLocalItemResult> {
  const key = localUriKey(item.uri);
  if (!key) {
    // Не удалось ключировать — выгружаем без учёта в реестре.
    return uploadLocalMediaItem(item, settings);
  }

  const existing = inFlightUploads.get(key);
  if (existing) return existing;

  cancelledUploadKeys.delete(key);
  activeUploads.set(key, 0);
  progressListeners.forEach((cb) => cb());

  let lastProgressUpdate = 0;
  const promise = uploadLocalMediaItem(
    item,
    settings,
    {
      keepRegistryLock: true,
      onProgress: (frac) => {
        const now = Date.now();
        if (frac === 1 || now - lastProgressUpdate >= 150) {
          lastProgressUpdate = now;
          activeUploads.set(key, frac);
          progressListeners.forEach((cb) => cb());
        }
      },
    },
  );

  inFlightUploads.set(key, promise);
  let result: UploadLocalItemResult | null = null;
  let error: unknown = null;
  try {
    result = await promise;
  } catch (e) {
    error = e;
  } finally {
    // Перед снятием блокировки дожидаемся всех подписчиков о завершении:
    // DeviceTabScreen за это время пересканирует папку и уберёт перенесённый
    // файл из списка, так что плитка не успеет разблокироваться раньше.
    const wasCancelled =
      Boolean(result?.cancelled) || error instanceof UploadCancelledError;
    if (!error && !wasCancelled) {
      activeUploads.set(key, 1);
      progressListeners.forEach((cb) => cb());
    }
    await Promise.allSettled(
      Array.from(finishListeners).map((cb) =>
        Promise.resolve(cb({
          uri: item.uri,
          ok: Boolean(result && !result.cancelled),
          cancelled: wasCancelled,
          error: wasCancelled ? undefined : error,
        })),
      ),
    );
    inFlightUploads.delete(key);
    activeUploads.delete(key);
    cancelledUploadKeys.delete(key);
    activeUploadCancelFns.delete(key);
    progressListeners.forEach((cb) => cb());
  }
  return result ?? {
    cancelled: true,
    docKey: "",
    msgId: 0,
    localUri: item.uri,
    size: item.size,
    mtimeSec: item.mtimeSec,
  };
}

export async function statFileInfo(
  uri: string,
  fallbackSize: number,
  fallbackMtime: number,
): Promise<{ exists: boolean; size: number; mtimeSec: number }> {
  try {
    const info = await LegacyFS.getInfoAsync(uri);
    if (info.exists) {
      const raw = Number(info.modificationTime ?? 0);
      const mtimeSec = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
      return {
        exists: true,
        size: Number(info.size ?? fallbackSize),
        mtimeSec: mtimeSec || fallbackMtime,
      };
    }
  } catch {}
  return { exists: false, size: fallbackSize, mtimeSec: fallbackMtime };
}

async function generateUniqueRandomId(): Promise<number> {
  for (let i = 0; i < 10; i++) {
    const id = generateRandomId();
    if (!(await isRandomIdPending(id))) return id;
  }
  return generateRandomId();
}/**
 * Одноразовое подтверждение: файлы становятся документами сообщества ВК.
 */
export async function ensureUploadPrivacyConfirmed(): Promise<boolean> {
  if (await hasUploadPrivacyAck()) return true;
  const accepted = await new Promise<boolean>((resolve) => {
    Alert.alert(
      "Файлы станут документами сообщества",
      "Файлы загружаются в раздел «Документы» сообщества ВК. В открытой группе они доступны по ссылке любому участнику, поэтому рекомендуется закрытая группа.",
      [
        { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
        { text: "Понятно", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
  if (!accepted) return false;
  await setUploadPrivacyAck();
  return true;
}

export interface UploadLocalItemInput {
  uri: string;
  name: string;
  ext: string;
  size: number;
  mtimeSec: number;
  folderPath: string;
}

export interface UploadLocalItemResult {
  cancelled: boolean;
  docKey: string;
  msgId: number;
  localUri: string;
  size: number;
  mtimeSec: number;
}

/**
 * Выгружает один локальный файл в VK Docs + чат сообщества, обновляет индекс
 * облака и связь local_cloud. Файл остаётся на своём исходном месте.
 */
export async function uploadLocalMediaItem(
  item: UploadLocalItemInput,
  settings: AppSettings,
  options: {
    onProgress?: (fraction: number) => void;
    shouldStop?: () => boolean;
    keepRegistryLock?: boolean;
  } = {},
): Promise<UploadLocalItemResult> {
  const { onProgress, shouldStop, keepRegistryLock } = options;
  const peerId = Number(settings.peerId);
  const key = localUriKey(item.uri);
  // Прогресс в общий реестр не чаще раза в ~150 мс, чтобы не спамить
  // ререндерами плиток на каждый тик createUploadTask.
  let lastRegistryProgress = 0;
  const wrappedOnProgress = (frac: number) => {
    onProgress?.(frac);
    const now = Date.now();
    if (key && (frac === 1 || now - lastRegistryProgress >= 150)) {
      lastRegistryProgress = now;
      if (activeUploads.has(key)) {
        activeUploads.set(key, frac);
        progressListeners.forEach((cb) => cb());
      }
    }
  };
  const chatKey = `${settings.groupId.replace(/\D/g, "")}:${peerId}`;

  let size = item.size;
  let mtimeSec = item.mtimeSec;
  if (size <= 0 || mtimeSec <= 0) {
    const info = await statFileInfo(item.uri, size, mtimeSec);
    size = info.size;
    mtimeSec = info.mtimeSec;
  }

  if (size > MAX_VK_DOC_BYTES) {
    throw new Error("Размер файла превышает лимит ВК (4 ГБ)");
  }

  const effectiveStop = () =>
    Boolean(shouldStop?.() || (key && cancelledUploadKeys.has(key)));
  const cancelledResult = (): UploadLocalItemResult => ({
    cancelled: true,
    docKey: "",
    msgId: 0,
    localUri: item.uri,
    size,
    mtimeSec,
  });

  if (effectiveStop()) {
    return cancelledResult();
  }

  const pkey = `${chatKey}|${key || item.uri}|${size}|${mtimeSec}`;
  const pending = await getPendingChat(pkey);
  let attach = pending?.attach ?? "";
  let savedDoc: any = null;
  if (pending?.doc_json) {
    try {
      savedDoc = JSON.parse(pending.doc_json);
    } catch {
      savedDoc = null;
    }
  }

  let randomId = Number(pending?.random_id ?? 0);
  if (!randomId) randomId = await generateUniqueRandomId();

  let result: UploadLocalItemResult | null = null;
  try {
    if (!attach) {
      try {
        savedDoc = await uploadFileToDocs(
          settings.vkToken,
          settings.groupId,
          item.uri,
          item.name,
          {
            onProgress: wrappedOnProgress,
            shouldStop: effectiveStop,
            registerCancel: (fn) => {
              if (!key) return;
              if (fn) activeUploadCancelFns.set(key, fn);
              else activeUploadCancelFns.delete(key);
            },
          },
        );
      } catch (err) {
        if (err instanceof UploadCancelledError || effectiveStop()) {
          return cancelledResult();
        }
        throw err;
      }
      attach = docToAttachment(savedDoc);
      await savePendingChat({
        pkey,
        chat_key: chatKey,
        attach,
        title: item.name,
        size,
        folder: item.folderPath,
        random_id: randomId,
        doc_json: JSON.stringify(savedDoc),
      });
    } else if (!pending?.random_id) {
      await savePendingChat({
        pkey,
        chat_key: chatKey,
        attach,
        title: pending?.title ?? item.name,
        size: pending?.size ?? size,
        folder: pending?.folder ?? item.folderPath,
        random_id: randomId,
        doc_json: pending?.doc_json ?? "",
      });
    }

    result = await chatMutex.runExclusive(async () => {
      if (effectiveStop()) return cancelledResult();

    const text = buildDocMessage(
      item.name,
      size,
      item.ext,
      mtimeSec,
      item.folderPath,
      docEternalUrl(savedDoc ?? attach),
    );

    const msgId = await sendDocMessage(
      settings.vkToken,
      peerId,
      attach,
      text,
      randomId,
    );
    await removePendingChat(pkey);

    await new Promise((res) => setTimeout(res, 350));

    if (!savedDoc) {
      savedDoc = await fetchDocFromMessage(
        settings.vkToken,
        peerId,
        msgId,
        attach,
      );
    }
    if (savedDoc) {
      const extLower = item.ext.toLowerCase();
      const isMedia =
        PHOTO_EXTS.has(extLower) || VIDEO_EXTS.has(extLower);
      // VK иногда отдаёт превью документа асинхронно (после обработки в
      // Docs). Для фото и видео повторно запрашиваем сообщение, если
      // превью ещё не появилось — messages.getById может его уже вернуть.
      if (isMedia && !savedDoc?.preview?.photo?.sizes) {
        const refetched = await fetchDocFromMessage(
          settings.vkToken,
          peerId,
          msgId,
          attach,
        );
        if (refetched?.preview?.photo?.sizes) {
          savedDoc = refetched;
        }
      }
      await upsertCloudDoc(docToCloudDoc(savedDoc, msgId, text));

      if (VIDEO_EXTS.has(item.ext.toLowerCase())) {
        const uploadedDocKey = `doc${savedDoc.owner_id}_${savedDoc.id}`;
        try {
          await ensureVideoThumbnailForLocalFile(item.uri, uploadedDocKey);
        } catch {}
      }
    }

    const docKey = savedDoc ? `doc${savedDoc.owner_id}_${savedDoc.id}` : "";
    if (savedDoc) {
      try {
        await saveLocalCloudLink({
          local_path: item.uri,
          size,
          mtime: mtimeSec,
          doc_key: docKey,
          msg_id: msgId,
          verified_at: Math.floor(Date.now() / 1000),
        });
      } catch (e) {
        if (__DEV__) {
          console.warn("saveLocalCloudLink failed:", e);
        }
      }
    }

    return {
      cancelled: false,
      docKey,
      msgId,
      localUri: item.uri,
      size,
      mtimeSec,
    };
    });
    return result;
  } finally {
    if (key) {
      activeUploadCancelFns.delete(key);
      if (!keepRegistryLock) {
        activeUploads.delete(key);
        cancelledUploadKeys.delete(key);
        progressListeners.forEach((cb) => cb());
      }
      // keepRegistryLock: ключ остаётся в реестре с прогрессом 1;
      // вызывающий код удалит его после пересканирования папки.
    }
  }
}
