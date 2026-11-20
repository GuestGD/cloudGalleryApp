import { Ionicons } from "@expo/vector-icons";
import { useEventListener } from "expo";
import { Directory, File, Paths } from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import { Image } from "expo-image";
import { Stack, useRouter } from "expo-router";
import { useVideoPlayer, VideoView } from "expo-video";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  ViewInstance,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import {
  countCloudDocsByMsgId,
  getCloudDocKeysByMsgId,
  getCloudDownload,
  loadSettings,
  removeCloudDocByDocKey,
  removeLocalCloudLink,
  updateCloudDocUrls,
} from "../lib/db";
import {
  deleteDownloaded,
  deleteLocalMediaFiles,
  downloadCloudDoc,
  downloadDocToVkCloud,
  ensureDownloadPermission,
  isDocDownloaded,
  VK_CLOUD_DIR,
} from "../lib/downloads";
import { extFromName, getSafeDownloadName } from "../lib/downloadName";
import {
  normalizeLocalUri,
  toFileUri,
  toLocalPath,
} from "../lib/localUri";
import {
  clearViewerSession,
  getViewerSession,
  removeViewerItemByMsgId,
  setViewerItems,
  ViewerItem,
} from "../lib/viewerStore";
import {
  deleteChatMessage,
  formatBytes,
  refreshDocUrl,
  FloodControlError,
} from "../lib/vk";
import {
  ensureUploadPrivacyConfirmed,
  uploadLocalMediaItem,
} from "../lib/upload";

const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);
const PHOTO_EXTS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "gif",
]);
const MEDIA_EXTS = new Set([...PHOTO_EXTS, ...VIDEO_EXTS]);

/** Временная папка для файлов, подготовленных к отправке во внешние приложения. */
function getShareTmpDir(): Directory {
  return new Directory(Paths.cache, "share_tmp");
}

/** Реально ли файл лежит на диске по file:// URI. */
async function fileExistsAsync(uri: string): Promise<boolean> {
  try {
    const info = await LegacyFS.getInfoAsync(toFileUri(uri));
    return info.exists ? true : false;
  } catch {
    return false;
  }
}

/** Код HTTP-ошибки из исключения скачивания (как в lib/downloads.ts). */
function extractHttpStatus(err: unknown): number {
  const message = String((err as any)?.message ?? err ?? "");
  const match = message.match(/HTTP\s+(\d{3})/i);
  return match ? Number(match[1]) : 0;
}

function ensureShareTmpDir(): void {
  const dir = getShareTmpDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
}

/**
 * Очистка старых временных файлов отправки. Не удаляем файл сразу после
 * Sharing.shareAsync: внешние приложения (Bluetooth и др.) читают
 * content:// URI асинхронно после возврата управления. Поэтому чистим
 * share_tmp перед подготовкой следующей отправки (и файлы старше 1 часа).
 */
async function cleanupShareTmp(maxAgeMs = 60 * 60 * 1000): Promise<void> {
  try {
    const dir = getShareTmpDir();
    if (!dir.exists) return;
    const cutoff = Date.now() - maxAgeMs;
    for (const entry of dir.list()) {
      if (!(entry instanceof File)) continue;
      let stale = false;
      try {
        const info = await LegacyFS.getInfoAsync(entry.uri);
        if (info.exists) {
          const raw = Number(info.modificationTime ?? 0);
          const mtime = raw > 1e12 ? raw : raw * 1000;
          stale = mtime > 0 && mtime < cutoff;
        } else {
          // Файла уже нет — временный мусор, удаляем.
          stale = true;
        }
      } catch {
        // Временная папка приложения — неразобранное тоже удаляем.
        stale = true;
      }
      if (stale) {
        try {
          entry.delete();
        } catch {}
      }
    }
  } catch {}
}

/**
 * Копирует файл во временную папку кэша под безопасным именем с расширением.
 * Гарантирует доступ FileProvider на Android для путей на внешней памяти и
 * имён с # / %.
 */
async function copyToShareTmp(
  srcUri: string,
  safeName: string,
): Promise<string> {
  ensureShareTmpDir();
  const dir = getShareTmpDir();
  const dest = new File(dir, safeName);
  try {
    if (dest.exists) dest.delete();
  } catch {}
  await new File(srcUri).copy(dest);
  if (!dest.exists) {
    throw new Error(
      "Не удалось подготовить временную копию файла для отправки.",
    );
  }
  return normalizeLocalUri(dest.uri);
}

/** MIME-тип (+ UTI для iOS) по расширению файла. */
function mimeTypeFor(ext: string): { mimeType: string; uti?: string } {
  const e = (ext || "").toLowerCase().replace(/^\./, "");
  switch (e) {
    case "jpg":
    case "jpeg":
      return { mimeType: "image/jpeg", uti: "public.jpeg" };
    case "png":
      return { mimeType: "image/png", uti: "public.png" };
    case "webp":
      return { mimeType: "image/webp" };
    case "gif":
      return { mimeType: "image/gif", uti: "com.compuserve.gif" };
    case "heic":
      return { mimeType: "image/heic", uti: "public.heic" };
    case "heif":
      return { mimeType: "image/heif", uti: "public.heif" };
    case "mp4":
      return { mimeType: "video/mp4", uti: "public.mpeg-4" };
    case "mov":
      return { mimeType: "video/quicktime", uti: "com.apple.quicktime-movie" };
    case "mkv":
      return { mimeType: "video/x-matroska", uti: "public.video" };
    case "webm":
      return { mimeType: "video/webm", uti: "public.video" };
    case "avi":
      return { mimeType: "video/x-msvideo", uti: "public.avi" };
    case "3gp":
      return { mimeType: "video/3gpp", uti: "public.3gpp" };
    default:
      return { mimeType: "application/octet-stream" };
  }
}

function ZoomableImage({
  uri,
  width,
  height,
  isZoomed,
  onZoomChange,
  onError,
}: {
  uri: string;
  width: number;
  height: number;
  isZoomed: boolean;
  onZoomChange: (zoomed: boolean) => void;
  onError?: () => void;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const savedTx = useSharedValue(0);
  const savedTy = useSharedValue(0);

  const clampPan = (val: number, maxVal: number) => {
    "worklet";
    return Math.max(-maxVal, Math.min(maxVal, val));
  };

  const doubleTap = useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(2)
        .onEnd(() => {
          const timingCfg = {
            duration: 180,
            reduceMotion: ReduceMotion.Never,
          };
          if (scale.value > 1.05) {
            scale.value = withTiming(1, timingCfg);
            savedScale.value = 1;
            tx.value = withTiming(0, timingCfg);
            ty.value = withTiming(0, timingCfg);
            savedTx.value = 0;
            savedTy.value = 0;
            scheduleOnRN(onZoomChange, false);
          } else {
            scale.value = withTiming(2.5, timingCfg);
            savedScale.value = 2.5;
            scheduleOnRN(onZoomChange, true);
          }
        }),
    // Shared values из useSharedValue стабильны между рендерами, поэтому
    // в зависимостях их не держим: мутировать их внутри жеста безопасно,
    // а линтер React Compiler иначе считает это изменением аргумента хука.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onZoomChange],
  );

  const pinch = useMemo(
    () =>
      Gesture.Pinch()
        .onUpdate((e) => {
          scale.value = Math.max(1, Math.min(5, savedScale.value * e.scale));
        })
        .onEnd(() => {
          const timingCfg = {
            duration: 150,
            reduceMotion: ReduceMotion.Never,
          };
          if (scale.value <= 1.05) {
            scale.value = withTiming(1, timingCfg);
            savedScale.value = 1;
            tx.value = withTiming(0, timingCfg);
            ty.value = withTiming(0, timingCfg);
            savedTx.value = 0;
            savedTy.value = 0;
            scheduleOnRN(onZoomChange, false);
          } else {
            savedScale.value = scale.value;
            scheduleOnRN(onZoomChange, true);
          }
        }),
    // Те же стабильные shared values — см. комментарий выше.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onZoomChange],
  );

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(isZoomed)
        .onUpdate((e) => {
          const maxX = Math.max(0, ((scale.value - 1) * width) / 2);
          const maxY = Math.max(0, ((scale.value - 1) * height) / 2);
          tx.value = clampPan(savedTx.value + e.translationX, maxX);
          ty.value = clampPan(savedTy.value + e.translationY, maxY);
        })
        .onEnd(() => {
          savedTx.value = tx.value;
          savedTy.value = ty.value;
        }),
    // Те же стабильные shared values — см. комментарий выше.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [height, isZoomed, width],
  );

  const composed = useMemo(
    () => Gesture.Simultaneous(doubleTap, pinch, pan),
    [doubleTap, pan, pinch],
  );

  const animStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: tx.value },
      { translateY: ty.value },
      { scale: scale.value },
    ],
  }));

  return (
    <GestureDetector gesture={composed}>
      <Animated.View style={[{ width, height }, styles.center, animStyle]}>
        <Image
          source={{ uri }}
          style={styles.media}
          contentFit="contain"
          onError={onError}
        />
      </Animated.View>
    </GestureDetector>
  );
}

/**
 * Активный видеослайд (P-15): нативный плеер создаётся только для него.
 * Неактивные слайды вообще не монтируют VideoView, поэтому в памяти
 * не держится до 3 декодеров одновременно (windowSize={3}).
 */
function ActiveVideoSlide({
  uri,
  width,
  height,
  onError,
}: {
  uri: string;
  width: number;
  height: number;
  onError?: () => void;
}) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    p.play();
  });

  // Протухшая ссылка VK проявляется как status === 'error': один раз
  // пробуем обновить её в родительском экране.
  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error") onError?.();
  });

  return (
    <View style={{ width, height }}>
      <VideoView
        player={player}
        style={styles.media}
        nativeControls
        contentFit="contain"
      />
    </View>
  );
}

function VideoSlide({
  uri,
  width,
  height,
  isActive,
  onError,
}: {
  uri: string;
  width: number;
  height: number;
  isActive: boolean;
  onError?: () => void;
}) {
  if (!isActive) {
    return (
      <View style={[styles.center, { width, height }]}>
        <Ionicons name="videocam" size={44} color="#4a5568" />
      </View>
    );
  }

  return (
    <ActiveVideoSlide
      uri={uri}
      width={width}
      height={height}
      onError={onError}
    />
  );
}

export default function ViewerScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  // Реальная высота контейнера просмотра между верхней и нижней панелями
  // измеряется через onLayout; до первого layout — безопасный fallback.
  const [stageHeight, setStageHeight] = useState<number | null>(null);

  const onStageLayout = useCallback(
    (e: any) => {
      const h = e.nativeEvent.layout.height;
      if (h > 0 && stageHeight !== h) setStageHeight(h);
    },
    [stageHeight],
  );

  const slideHeight =
    stageHeight ?? Math.max(240, height - 185 - insets.bottom);

  const session = useMemo(() => getViewerSession(), []);
  const [items, setItems] = useState<ViewerItem[]>(session.items);
  const [activeIndex, setActiveIndex] = useState(session.initialIndex);
  const [isZoomed, setIsZoomed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [deletingLocal, setDeletingLocal] = useState(false);
  const [deletingChat, setDeletingChat] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [downloadPct, setDownloadPct] = useState(0);
  const [isDownloaded, setIsDownloaded] = useState(false);
  const mountedRef = useRef(true);
  const [showInfo, setShowInfo] = useState(false);
  const [mediaInfo, setMediaInfo] = useState<{
    url: string;
    width: number;
    height: number;
  } | null>(null);
  const [shareMenu, setShareMenu] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; right: number } | null>(null);
  // Снимок элемента на момент открытия меню — пункты меню работают с ним, а не
  // с текущим слайдом (пользователь мог листать, пока меню открыто).
  const menuItemRef = useRef<ViewerItem | null>(null);
  const moreBtnRef = useRef<ViewInstance | null>(null);

  const current = items[activeIndex];
  const showTopBar = Boolean(current && (current.isLocal || !!current.msgId));
  const itemsRef = useRef(items);
  // Одна попытка обновления на документ: битый файл не должен вызывать
  // бесконечный цикл «ошибка → refresh → та же ошибка».
  const refreshAttemptedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  /**
   * Временная ссылка VK протухает. Если картинка/видео не загрузились,
   * один раз запрашиваем свежий url, сохраняем его в cloud_docs и
   * подменяем в текущей сессии просмотра.
   */
  const refreshStaleUrl = useCallback(async (item: ViewerItem | undefined) => {
    if (!item || item.isLocal || !item.docKey || !item.msgId) return;
    const docKey = item.docKey;
    if (refreshAttemptedRef.current.has(docKey)) return;
    refreshAttemptedRef.current.add(docKey);

    try {
      const s = await loadSettings();
      if (!s.vkToken || !s.peerId) return;
      const fresh = await refreshDocUrl(
        s.vkToken,
        Number(s.peerId),
        item.msgId,
        docKey,
      );
      if (!fresh || fresh === item.url) return;

      await updateCloudDocUrls([{ docKey, url: fresh }]);
      const next = itemsRef.current.map((it) =>
        it.docKey === docKey ? { ...it, url: fresh } : it,
      );
      itemsRef.current = next;
      setItems(next);
      setViewerItems(next);
    } catch (error) {
      if (__DEV__) {
        console.warn("refreshStaleUrl failed:", error);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    const syncDownloadedFlag = async () => {
      if (!current || current.isLocal || !current.docKey) {
        if (!cancelled) setIsDownloaded(false);
        return;
      }
      let downloaded = false;
      try {
        downloaded = await isDocDownloaded(current.docKey);
      } catch {
        downloaded = false;
      }
      if (!cancelled) setIsDownloaded(downloaded);
    };

    // Проверка асинхронная, поэтому setState не вызывается синхронно в эффекте.
    void syncDownloadedFlag();

    return () => {
      cancelled = true;
    };
  }, [current]);

  useEffect(() => {
    if (!current || !showInfo) return;
    const isImage = !VIDEO_EXTS.has((current.ext ?? "").toLowerCase());
    if (!isImage) return;
    // Размеры уже известны из preview VK — оригинал не скачиваем (P-09).
    if ((current.width ?? 0) > 0 && (current.height ?? 0) > 0) return;
    // Для удалённых файлов вообще не тянем оригинал только ради размеров.
    if (!current.isLocal) return;
    const url = current.url;
    let cancelled = false;
    Image.loadAsync(url)
      .then((ref) => {
        if (cancelled) return;
        setMediaInfo({ url, width: ref.width, height: ref.height });
      })
      .catch(() => {
        if (!cancelled) setMediaInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [current, showInfo]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearViewerSession();
    };
  }, []);

  const handleZoomChange = useCallback((zoomed: boolean) => {
    setIsZoomed(zoomed);
  }, []);

  // Прямой объект options (не функция): иначе Expo Router ругается на
  // «Stack.Screen: Function-form options are not supported».
  // headerRight вынесен в useCallback, чтобы не перерендерить заголовок
  // при каждом рендере; сам заголовок пересчитывается при каждом рендере,
  // поэтому корректно обновляется при свайпе слайдов (activeIndex/current).
  const headerRight = useCallback(
    () => (
      <Pressable
        style={styles.infoBtn}
        onPress={() => setShowInfo(true)}
        hitSlop={8}
      >
        <Ionicons
          name="information-circle-outline"
          size={24}
          color="#f0f4f8"
        />
      </Pressable>
    ),
    [],
  );

  const handleDownload = async () => {
    if (!current || isDownloaded || downloading) return;
    setDownloading(true);
    setDownloadPct(0);
    try {
      // Медиа требует доступа к галерее; для документов (PDF/ZIP) достаточно
      // записи в Pictures/vkCloud, которую проверит сам downloadDocToVkCloud.
      const ext = ((current.ext ?? "") || extFromName(current.title))
        .toLowerCase();
      const isMediaFile = MEDIA_EXTS.has(ext);
      if (isMediaFile) {
        const ok = await ensureDownloadPermission();
        if (!ok) {
          Alert.alert(
            "Нет доступа",
            "Разреши сохранение в галерею или выдай «Доступ ко всем файлам» в настройках Android.",
          );
          return;
        }
      }

      if (current.docKey) {
        await downloadCloudDoc(
          {
            doc_key: current.docKey,
            msg_id: current.msgId ?? 0,
            url: current.url,
            title: current.title,
            ext: current.ext,
          },
          { onProgress: (frac) => setDownloadPct(Math.round(frac * 100)) },
        );
      } else {
        await downloadDocToVkCloud(current.url, current.title, current.ext, {
          onProgress: (frac) => setDownloadPct(Math.round(frac * 100)),
        });
      }
      setIsDownloaded(true);
    } catch (e: any) {
      Alert.alert("Ошибка скачивания", e?.message ?? String(e));
    } finally {
      setDownloading(false);
      setDownloadPct(0);
    }
  };

  const handleDeleteFromDevice = async () => {
    if (!current || deletingLocal) return;
    if (!current.docKey) {
      Alert.alert(
        "Ошибка",
        "Не удалось определить документ — удаление по имени файла небезопасно.",
      );
      return;
    }
    setDeletingLocal(true);
    try {
      // Удаляем ровно эту локальную копию по doc_key (B-02).
      const res = await deleteDownloaded([{ docKey: current.docKey }]);
      setIsDownloaded(await isDocDownloaded(current.docKey));
      if (res.failed > 0) {
        Alert.alert("Ошибка", "Не удалось удалить файл с устройства.");
      }
    } catch (e: any) {
      Alert.alert("Ошибка", e?.message ?? String(e));
    } finally {
      setDeletingLocal(false);
    }
  };

  const handleDeleteLocal = async () => {
    if (!current || deletingLocal) return;
    setDeletingLocal(true);
    try {
      const confirmed = await new Promise<boolean>((resolve) => {
        Alert.alert(
          "Удалить с устройства?",
          "Файл будет удалён из памяти телефона.",
          [
            { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
            { text: "Удалить", style: "destructive", onPress: () => resolve(true) },
          ],
          // Закрытие диалога «Назад»/тапом мимо не должно оставлять UI занятым (B-12).
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      });
      if (!confirmed) return;

      const isVkCloud = normalizeLocalUri(current.url).startsWith(
        `${normalizeLocalUri(VK_CLOUD_DIR)}/`,
      );
      if (isVkCloud) {
        // Точный URI, а не имя файла: одноимённых копий может быть много (B-02).
        const res = await deleteDownloaded([{ localUri: current.url }]);
        if (res.failed > 0) {
          throw new Error("Не удалось удалить файл.");
        }
        await removeLocalCloudLink(current.url);
      } else {
        // Файл вне Pictures/vkCloud: удаляем через MediaStore, иначе в галерее
        // остаются битые thumbnail (B-16).
        const res = await deleteLocalMediaFiles([current.url]);
        if (res.failed > 0) {
          throw new Error("Не удалось удалить файл.");
        }
        await removeLocalCloudLink(current.url);
      }

      const next = items.filter((_, idx) => idx !== activeIndex);
      if (!next.length) {
        router.back();
        return;
      }
      setIsZoomed(false);
      setViewerItems(next);
      setItems(next);
      setActiveIndex((prev) => Math.min(prev, next.length - 1));
    } catch (e: any) {
      Alert.alert("Ошибка", e?.message ?? String(e));
    } finally {
      setDeletingLocal(false);
    }
  };

  const handleDeleteFromChat = async () => {
    if (!current?.msgId || deletingChat) return;
    const msgId = current.msgId;

    // Одно сообщение VK может содержать несколько документов, а
    // messages.delete удаляет сообщение целиком (B-05).
    let total = 0;
    try {
      total = await countCloudDocsByMsgId(msgId);
    } catch {
      total = 0;
    }
    const warning =
      total > 1
        ? `В этом сообщении ${total} файлов — будут удалены ВСЕ. Действие необратимо для всех участников чата.`
        : "Сообщение будет удалено из чата ВК. Действие необратимо для всех участников.";

    Alert.alert("Удалить из облака?", warning, [
      { text: "Отмена", style: "cancel" },
      {
        text: "Удалить",
        style: "destructive",
        onPress: async () => {
          setDeletingChat(true);
          try {
            const s = await loadSettings();
            const docKeys = await getCloudDocKeysByMsgId(msgId);
            await deleteChatMessage(s.vkToken, msgId);
            // Удаляем записи индекса по doc_key, а не «всё по msg_id» (B-05).
            for (const docKey of docKeys) {
              await removeCloudDocByDocKey(docKey);
            }
            removeViewerItemByMsgId(msgId);

            const next = items.filter((i) => i.msgId !== msgId);
            if (!next.length) {
              router.back();
              return;
            }
            setIsZoomed(false);
            setViewerItems(next);
            setItems(next);
            setActiveIndex((prev) => Math.min(prev, next.length - 1));
          } catch (e: any) {
            Alert.alert("Ошибка", e?.message ?? String(e));
          } finally {
            setDeletingChat(false);
          }
        },
      },
    ]);
  };

  const handleUploadToCloud = async () => {
    const targetIndex = activeIndex;
    const target = itemsRef.current[targetIndex];
    if (
      !target ||
      !target.isLocal ||
      target.inCloud ||
      uploading ||
      deletingLocal
    ) {
      return;
    }

    const s = await loadSettings();
    if (!mountedRef.current) return;
    if (!s.vkToken || !s.groupId || !s.peerId) {
      Alert.alert(
        "Нет настроек VK",
        "Сначала заполни токен, ID группы и проверь VK на вкладке Настройки.",
      );
      return;
    }

    if (!(await ensureUploadPrivacyConfirmed())) return;
    if (!mountedRef.current) return;

    const fullPath = target.filePath || toLocalPath(target.url);
    const cleanPath = fullPath.replace(/\/+$/, "");
    const slashIdx = cleanPath.lastIndexOf("/");
    const folderPath = slashIdx > 0 ? cleanPath.slice(0, slashIdx) : "";
    const ext = (target.ext || extFromName(target.title)).toLowerCase();

    setUploading(true);
    setUploadPct(0);
    let lastProgressUpdate = 0;

    try {
      const result = await uploadLocalMediaItem(
        {
          uri: target.url,
          name: target.title,
          ext,
          size: target.size,
          mtimeSec: target.mtimeSec ?? 0,
          folderPath,
        },
        s,
        {
          onProgress: (frac) => {
            if (!mountedRef.current) return;
            const now = Date.now();
            if (frac === 1 || now - lastProgressUpdate >= 200) {
              lastProgressUpdate = now;
              setUploadPct(Math.round(frac * 100));
            }
          },
        },
      );

      if (result.cancelled || !mountedRef.current) return;

      const next = itemsRef.current.map((it, idx) =>
        idx === targetIndex
          ? {
              ...it,
              inCloud: true,
              url: result.localUri,
              filePath: toLocalPath(result.localUri),
              size: result.size,
              mtimeSec: result.mtimeSec,
            }
          : it,
      );
      itemsRef.current = next;
      setItems(next);
      setViewerItems(next);
    } catch (e: any) {
      if (!mountedRef.current) return;
      if (e instanceof FloodControlError) {
        Alert.alert(
          "Лимит ВК (100 сообщений за раз)",
          "Отправь любое сообщение (хоть '.') в чат группы ВК и повтори загрузку. Уже загруженный файл остаётся в очереди и отправится при следующем запуске.",
        );
      } else {
        Alert.alert("Ошибка загрузки", e?.message ?? String(e));
      }
    } finally {
      if (mountedRef.current) {
        setUploading(false);
        setUploadPct(0);
      }
    }
  };

  const closeShareMenu = useCallback(() => {
    setShareMenu(false);
    setMenuAnchor(null);
  }, []);

  const openShareMenu = useCallback(() => {
    if (!current) return;
    menuItemRef.current = current;
    const btn = moreBtnRef.current;
    if (btn) {
      // Координаты кнопки в окне — меню позиционируем относительно всего
      // модального оверлея (на весь экран), а не относительно контейнера.
      btn.measureInWindow((x, y, w, h) => {
        let top = y + h + 6;
        // Убедимся, что меню целиком помещается на экране.
        const maxTop = Math.max(0, height - 50);
        if (top > maxTop) top = maxTop;
        if (top < 0) top = 0;
        setMenuAnchor({ top, right: 12 });
        setShareMenu(true);
      });
      return;
    }
    // Fallback: если ref ещё не привязался — прижимаем к правому краю сверху.
    setMenuAnchor({ top: 12, right: 12 });
    setShareMenu(true);
  }, [current, height]);

  /**
   * Отправка файла через системный диалог (Bluetooth, мессенджеры и др.).
   * Временный файл не удаляется сразу после shareAsync: внешние приложения
   * могут читать content:// URI асинхронно уже после возврата управления.
   * Старые файлы в share_tmp чистятся перед каждой новой отправкой.
   */
  const handleSendFile = useCallback(async () => {
    const item = menuItemRef.current;
    closeShareMenu();
    if (!item) return;

    setSharing(true);
    let localFileUri: string | null = null;
    try {
      // expo-sharing загружается лениво: маршрут не должен падать на старых
      // сборках без нативного модуля ExpoSharing.
      let Sharing: typeof import("expo-sharing");
      try {
        Sharing = await import("expo-sharing");
      } catch {
        Alert.alert(
          "Отправка недоступна",
          "Нативный модуль ExpoSharing не найден. Пересоберите приложение с пакетом expo-sharing.",
        );
        return;
      }

      const isAvailable = await Sharing.isAvailableAsync();
      if (!isAvailable) {
        Alert.alert(
          "Отправка недоступна",
          "Системная отправка файлов не поддерживается на этом устройстве.",
        );
        return;
      }

      const safeName = getSafeDownloadName(item.title, item.ext);
      const rawExt = (item.ext || extFromName(item.title) || "")
        .replace(/^\./, "")
        .toLowerCase();
      const { mimeType, uti } = mimeTypeFor(rawExt);

      // Чистим старые временные файлы перед подготовкой новой отправки.
      await cleanupShareTmp();

      if (item.isLocal) {
        // Локальный файл: копируем во временную папку кэша под безопасным
        // именем — FileProvider на Android надёжно отдаёт такой файл даже для
        // путей на внешней памяти и имён с # / %.
        if (item.url.startsWith("file://")) {
          localFileUri = await copyToShareTmp(item.url, safeName);
        } else {
          // content:// и др. валидные URI отдаём как есть.
          localFileUri = item.url;
        }
      } else {
        // Облачный файл: отдаём уже скачанную копию — без лишнего трафика.
        let localUri: string | null = null;
        if (item.docKey) {
          const row = await getCloudDownload(item.docKey);
          if (
            row?.local_uri &&
            row.local_uri.startsWith("file://") &&
            (await fileExistsAsync(row.local_uri))
          ) {
            // Скачанная копия облака: копируем во временную папку под
            // безопасным именем, чтобы FileProvider гарантированно отдавал
            // файл, в т.ч. из Pictures/vkCloud и с именами на # / %.
            localUri = await copyToShareTmp(toFileUri(row.local_uri), safeName);
          }
        }
        if (!localUri) {
          if (!item.docKey || !item.msgId) {
            throw new Error(
              "Не удалось подготовить файл облака для отправки.",
            );
          }
          const s = await loadSettings();
          let url = item.url;
          let triedRefresh = false;
          ensureShareTmpDir();
          const tmpDir = getShareTmpDir();
          const tmpFile = new File(tmpDir, safeName);
          try {
            if (tmpFile.exists) tmpFile.delete();
          } catch {}
          for (;;) {
            try {
              const res = await LegacyFS.downloadAsync(url, tmpFile.uri);
              if (
                !res ||
                (res.status != null && (res.status < 200 || res.status >= 300))
              ) {
                throw new Error(`HTTP ${res?.status ?? "unknown"}`);
              }
              break;
            } catch (err: any) {
              const status = extractHttpStatus(err);
              if (
                !triedRefresh &&
                (status === 403 || status === 404) &&
                s.vkToken &&
                s.peerId
              ) {
                // Механизм обновления протухшей ссылки, как в downloadCloudDoc.
                triedRefresh = true;
                const fresh = await refreshDocUrl(
                  s.vkToken,
                  Number(s.peerId),
                  item.msgId,
                  item.docKey,
                );
                if (fresh && fresh !== url) {
                  await updateCloudDocUrls([
                    { docKey: item.docKey, url: fresh },
                  ]);
                  url = fresh;
                  continue;
                }
              }
              throw err;
            }
          }
          if (!(await fileExistsAsync(tmpFile.uri))) {
            throw new Error("Файл не был скачан.");
          }
          localUri = normalizeLocalUri(tmpFile.uri);
        }
        localFileUri = localUri;
      }

      if (!localFileUri) {
        throw new Error("Не удалось подготовить файл для отправки.");
      }

      await Sharing.shareAsync(localFileUri, {
        mimeType,
        ...(uti ? { UTI: uti } : {}),
        dialogTitle: item.title,
      });
      // Не удаляем файл здесь: Bluetooth и др. читают content:// URI
      // асинхронно после возврата управления из shareAsync.
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/cancel/i.test(msg)) return; // пользователь закрыл меню без выбора
      Alert.alert("Ошибка отправки", msg);
    } finally {
      setSharing(false);
      menuItemRef.current = null;
    }
  }, [closeShareMenu]);

  if (!current) {
    return (
      <View style={[styles.root, styles.center]}>
        <Text style={styles.meta}>Нет файла для просмотра</Text>
      </View>
    );
  }

  const isVideoFile = VIDEO_EXTS.has((current.ext ?? "").toLowerCase());
  const knownCloudDimensions =
    (current.width ?? 0) > 0 && (current.height ?? 0) > 0
      ? { width: current.width ?? 0, height: current.height ?? 0 }
      : null;
  const mediaDimensions =
    knownCloudDimensions ??
    (mediaInfo && mediaInfo.url === current.url ? mediaInfo : null);

  // Описания пунктов меню «Ещё» — легко расширяется новыми действиями:
  // добавьте новый объект с id/label/icon/onPress (и при besoin disabled/danger).
  const shareMenuItems = [
    {
      id: "send",
      label: "Отправить",
      icon: "share-social",
      disabled: sharing,
      danger: false,
      onPress: handleSendFile,
    },
    // Пример нового пункта:
    // { id: "copy", label: "Скопировать путь", icon: "clipboard-outline", onPress: handleCopyPath },
  ] as const;

  return (
    <View style={styles.root}>
      <Stack.Screen
        options={{
          title: `${activeIndex + 1} / ${items.length} · ${current.title}`,
          headerRight,
        }}
      />

      {showTopBar && (
        <View style={styles.topBar}>
          {current.msgId ? (
            <Pressable
              style={[styles.topBarBtn, deletingChat && styles.btnDisabled]}
              onPress={handleDeleteFromChat}
              disabled={deletingChat}
            >
              {deletingChat ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : (
                <>
                  <Ionicons name="trash-outline" size={16} color="#fff" />
                  <Text style={styles.topBarBtnText}>Удалить из чата</Text>
                </>
              )}
            </Pressable>
          ) : current.isLocal && !current.inCloud ? (
            <Pressable
              style={[
                styles.topBarUploadBtn,
                (uploading || deletingLocal) && styles.btnDisabled,
              ]}
              onPress={handleUploadToCloud}
              disabled={uploading || deletingLocal}
            >
              {uploading ? (
                <View style={styles.btnContent}>
                  <ActivityIndicator size="small" color="#fff" />
                  <Text style={styles.topBarBtnText}>
                    {uploadPct > 0 ? `Загрузка ${uploadPct}%` : "Загрузка..."}
                  </Text>
                </View>
              ) : (
                <>
                  <Ionicons
                    name="cloud-upload-outline"
                    size={16}
                    color="#fff"
                  />
                  <Text style={styles.topBarBtnText}>В облако</Text>
                </>
              )}
            </Pressable>
          ) : current.isLocal && current.inCloud ? (
            <View style={styles.topBarInCloudBadge}>
              <Ionicons name="cloud-done" size={15} color="#4cd97b" />
              <Text style={styles.topBarInCloudText}>В облаке</Text>
            </View>
          ) : null}
          <Pressable
            ref={moreBtnRef}
            style={[
              styles.topBarMoreBtn,
              (sharing || uploading) && styles.btnDisabled,
            ]}
            onPress={openShareMenu}
            hitSlop={8}
            disabled={sharing || uploading}
          >
            {sharing ? (
              <ActivityIndicator size="small" color="#f0f4f8" />
            ) : (
              <Ionicons name="ellipsis-vertical" size={18} color="#f0f4f8" />
            )}
            <Text style={styles.topBarBtnText}>Ещё</Text>
          </Pressable>
        </View>
      )}

      <View style={styles.stage} onLayout={onStageLayout}>
        <FlatList
          style={{ height: slideHeight }}
          data={items}
          horizontal
          pagingEnabled
          scrollEnabled={!isZoomed && !uploading}
          showsHorizontalScrollIndicator={false}
          initialScrollIndex={session.initialIndex}
          initialNumToRender={1}
          maxToRenderPerBatch={2}
          windowSize={3}
          keyExtractor={(item) =>
            item.docKey
              ? item.docKey
              : item.stableKey
                ? item.stableKey
                : `${item.msgId ?? "local"}_${item.url}`
          }
          getItemLayout={(_, index) => ({
            length: width,
            offset: width * index,
            index,
          })}
          onMomentumScrollEnd={(e) => {
            const idx = Math.round(e.nativeEvent.contentOffset.x / width);
            if (idx >= 0 && idx < items.length) {
              setIsZoomed(false);
              setActiveIndex(idx);
            }
          }}
          renderItem={({ item, index }) => {
            const isVideo = VIDEO_EXTS.has((item.ext ?? "").toLowerCase());
            return isVideo ? (
              <VideoSlide
                uri={item.url}
                width={width}
                height={slideHeight}
                isActive={index === activeIndex}
                onError={() => {
                  void refreshStaleUrl(item);
                }}
              />
            ) : (
              <ZoomableImage
                uri={item.url}
                width={width}
                height={slideHeight}
                isZoomed={isZoomed && index === activeIndex}
                onZoomChange={handleZoomChange}
                onError={() => {
                  void refreshStaleUrl(item);
                }}
              />
            );
          }}
        />
      </View>

      <View style={[styles.footer, { paddingBottom: 12 + insets.bottom }]}>
        <Text style={styles.meta} numberOfLines={2}>
          {current.title} · {formatBytes(current.size)}
        </Text>
        {!current.isLocal && isDownloaded ? (
          <View style={styles.savedRow}>
            <Ionicons name="checkmark-circle" size={15} color="#4cd97b" />
            <Text style={styles.savedTxt}>Скачано в Pictures/vkCloud</Text>
          </View>
        ) : null}
        {current.isLocal ? (
          <Pressable
            style={[
              styles.btnDeleteLocal,
              (deletingLocal || uploading) && styles.btnDisabled,
            ]}
            onPress={handleDeleteLocal}
            disabled={deletingLocal || uploading}
          >
            {deletingLocal ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <>
                <Ionicons name="trash-outline" size={16} color="#fff" />
                <Text style={styles.btnTxt}>Удалить с устройства</Text>
              </>
            )}
          </Pressable>
        ) : (
          <View style={styles.actions}>
            {isDownloaded ? (
              <Pressable
                style={[
                  styles.btnDeleteLocal,
                  styles.btnGrow,
                  (deletingLocal || uploading) && styles.btnDisabled,
                ]}
                onPress={handleDeleteFromDevice}
                disabled={deletingLocal || uploading}
              >
                {deletingLocal ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <>
                    <Ionicons name="trash-outline" size={16} color="#fff" />
                    <Text style={styles.btnTxt}>Удалить с устройства</Text>
                  </>
                )}
              </Pressable>
            ) : (
              <Pressable
                style={[styles.btn, downloading && { opacity: 0.7 }]}
                onPress={handleDownload}
                disabled={downloading}
              >
                {downloading ? (
                  <View style={styles.btnContent}>
                    <ActivityIndicator size="small" color="#fff" />
                    <Text style={styles.btnTxt}>
                      {downloadPct > 0 ? `${downloadPct}%` : "Скачиваю..."}
                    </Text>
                  </View>
                ) : (
                  <Text style={styles.btnTxt}>Скачать в Pictures/vkCloud</Text>
                )}
              </Pressable>
            )}
          </View>
        )}
      </View>

      <Modal
        visible={showInfo}
        transparent
        animationType="fade"
        onRequestClose={() => setShowInfo(false)}
      >
        <View style={styles.modalOverlay}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setShowInfo(false)}
          />
          <Pressable
            style={styles.modalContainer}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Свойства файла</Text>
              <Pressable
                style={styles.modalCloseBtn}
                onPress={() => setShowInfo(false)}
                hitSlop={8}
              >
                <Ionicons name="close" size={20} color="#a5b1c2" />
              </Pressable>
            </View>
            <View style={styles.modalDivider} />

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Имя</Text>
              <Text style={styles.modalValue} numberOfLines={3}>
                {current.title}
              </Text>
            </View>

            {mediaDimensions ? (
              <View style={styles.modalRow}>
                <Text style={styles.modalLabel}>Разрешение</Text>
                <Text style={styles.modalValue}>
                  {mediaDimensions.width} × {mediaDimensions.height}
                </Text>
              </View>
            ) : null}

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Размер</Text>
              <Text style={styles.modalValue}>
                {formatBytes(current.size)} ({current.size} байт)
              </Text>
            </View>

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Тип</Text>
              <Text style={styles.modalValue}>
                {isVideoFile ? "Видео" : "Изображение"}
                {current.ext ? ` · ${current.ext.toUpperCase()}` : ""}
              </Text>
            </View>

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Статус</Text>
              <Text style={styles.modalValue}>
                {current.msgId || current.inCloud
                  ? "Загружено в облако"
                  : isDownloaded
                    ? "Скачано из облака"
                    : "Локальный файл"}
              </Text>
            </View>

            <View style={[styles.modalRow, styles.modalRowLast]}>
              <Text style={styles.modalLabel}>Путь</Text>
              <Text style={styles.modalValue} numberOfLines={4}>
                {current.filePath || current.url}
              </Text>
            </View>
          </Pressable>
        </View>
      </Modal>

      <Modal
        visible={shareMenu}
        transparent
        animationType="fade"
        onRequestClose={closeShareMenu}
      >
        <View style={styles.shareModalOverlay}>
          <Pressable style={StyleSheet.absoluteFill} onPress={closeShareMenu} />
          {menuAnchor && (
            <View
              style={[
                styles.shareMenu,
                { top: menuAnchor.top, right: menuAnchor.right },
              ]}
            >
              {shareMenuItems.map((item) => (
                <Pressable
                  key={item.id}
                  style={[
                    styles.shareMenuRow,
                    item.disabled && styles.shareMenuRowDisabled,
                  ]}
                  onPress={() => {
                    closeShareMenu();
                    void item.onPress();
                  }}
                  disabled={item.disabled}
                >
                  <Ionicons
                    name={item.icon}
                    size={18}
                    color={item.disabled ? "#8b97a8" : "#f0f4f8"}
                  />
                  <Text
                    style={[
                      styles.shareMenuLabel,
                      item.disabled && { color: "#8b97a8" },
                      item.danger && { color: "#ff7878" },
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
        </View>
      </Modal>

    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  center: { justifyContent: "center", alignItems: "center" },
  // Контейнер области просмотра между верхней и нижней панелями; его реальная
  // высота измеряется через onLayout.
  stage: { flex: 1 },
  media: { width: "100%", height: "100%" },
  footer: {
    backgroundColor: "#12161e",
    paddingHorizontal: 12,
    paddingTop: 10,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
  },
  // Верхняя панель с кнопкой «Удалить из чата» (только для облачных элементов).
  topBar: {
    backgroundColor: "#12161e",
    borderBottomWidth: 1,
    borderBottomColor: "#232a36",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  topBarMoreBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    marginLeft: "auto",
    backgroundColor: "#1e2633",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  topBarUploadBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  topBarInCloudBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(38, 155, 75, 0.16)",
    borderWidth: 1,
    borderColor: "rgba(76, 217, 123, 0.35)",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  topBarInCloudText: {
    color: "#4cd97b",
    fontSize: 12,
    fontWeight: "600",
  },
  topBarBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#7a2424",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  topBarBtnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  // Всплывающее меню «Ещё» — позиционируется абсолютно под правым краем topBar.
  shareModalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  shareMenu: {
    position: "absolute",
    backgroundColor: "#161c26",
    borderWidth: 1,
    borderColor: "#232a36",
    borderRadius: 10,
    minWidth: 140,
    maxWidth: 280,
    elevation: 8,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
  },
  shareMenuRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#1f2a39",
  },
  shareMenuRowDisabled: { opacity: 0.5 },
  shareMenuLabel: {
    color: "#f0f4f8",
    fontSize: 14,
    marginLeft: 10,
    flexShrink: 1,
  },
  meta: { color: "#d5dde6", fontSize: 13 },
  savedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  savedTxt: {
    color: "#4cd97b",
    fontSize: 12,
    fontWeight: "600",
  },
  actions: { flexDirection: "row", gap: 8 },
  btn: {
    flex: 1,
    backgroundColor: "#2d7ff9",
    padding: 12,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  btnDeleteLocal: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#c94040",
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 8,
    minHeight: 44,
  },
  btnGrow: { flex: 1 },
  btnDisabled: { opacity: 0.6 },
  btnContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  btnDanger: {
    backgroundColor: "#7a2424",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  btnTxt: { color: "#fff", fontWeight: "600", fontSize: 13 },
  infoBtn: { marginRight: 8, padding: 4 },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.72)",
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  modalContainer: {
    backgroundColor: "#161c26",
    borderRadius: 12,
    paddingTop: 14,
    paddingHorizontal: 16,
    paddingBottom: 16,
    maxWidth: 360,
    width: "100%",
    borderWidth: 1,
    borderColor: "#232a36",
    elevation: 12,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  modalCloseBtn: { padding: 4 },
  modalDivider: {
    height: 1,
    backgroundColor: "#232a36",
    marginTop: 10,
    marginBottom: 12,
  },
  modalTitle: {
    color: "#f0f4f8",
    fontSize: 16,
    fontWeight: "700",
    flexShrink: 1,
  },
  modalRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
    marginBottom: 10,
  },
  modalRowLast: { marginBottom: 0 },
  modalLabel: { color: "#8b97a8", fontSize: 13, flexShrink: 0 },
  modalValue: { color: "#f0f4f8", fontSize: 13, flex: 1, textAlign: "right" },
});
