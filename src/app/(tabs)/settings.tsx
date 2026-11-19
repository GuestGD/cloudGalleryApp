import Constants from "expo-constants";
import * as IntentLauncher from "expo-intent-launcher";
import * as MediaLibrary from "expo-media-library/legacy";
import { useEffect, useState } from "react";
import {
  Alert,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  loadSettings,
  saveSettings,
  clearCloudDocs,
  clearPendingChat,
} from "../../lib/db";
import { detectPeerId, fetchGroupInfo, fetchPeerLabel } from "../../lib/vk";

/** Корни, внутри которых разрешено хранить уже выгруженные файлы (S-01). */
const ALLOWED_UPLOAD_ROOTS = [
  "/storage/emulated/0/Pictures",
  "/storage/emulated/0/DCIM",
  "/storage/emulated/0/Download",
];

/** Идентификатор пакета для системного диалога «Все файлы» (B-21). */
const APP_PACKAGE =
  Constants.expoConfig?.android?.package ?? "com.anonymous.CloudGalleryApp";

/** GROUP_ID — только цифры (ведущий «-» у id сообщества отбрасывается). */
export function sanitizeGroupId(raw: string): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) {
    throw new Error("ID группы должен содержать только цифры");
  }
  return digits;
}

/**
 * peer_id: пустая строка (автоопределение) либо целое положительное число.
 * Текст, отрицательные числа и лишние символы отклоняются (S-01).
 */
export function sanitizePeerId(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (!/^\d+$/.test(value)) {
    throw new Error(
      "peer_id должен быть целым положительным числом или пустым (автоопределение)",
    );
  }
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error("peer_id должен быть целым положительным числом");
  }
  return String(num);
}

/**
 * Папка для уже загруженных файлов: /sdcard приводится к /storage/emulated/0
 * только в начале пути, лишние слэши схлопываются, сегменты «..»/«.» и пути
 * вне разрешённых корней отклоняются (S-01).
 */
export function sanitizeUploadedDir(raw: string): string {
  let path = String(raw ?? "").trim();
  if (path.startsWith("file://")) path = path.slice("file://".length);

  // /sdcard — симлинк, но заменяем только префикс, а не первое вхождение.
  path = path.replace(/^\/sdcard(?=\/|$)/, "/storage/emulated/0");
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");

  if (!path.startsWith("/")) {
    throw new Error("Путь к папке должен быть абсолютным");
  }

  const segments = path.split("/");
  if (segments.some((s) => s === ".." || s === ".")) {
    throw new Error("Путь к папке не должен содержать «..» или «.»");
  }

  const allowed = ALLOWED_UPLOAD_ROOTS.some(
    (root) => path === root || path.startsWith(`${root}/`),
  );
  if (!allowed) {
    throw new Error(
      `Папка должна находиться внутри:\n${ALLOWED_UPLOAD_ROOTS.join("\n")}`,
    );
  }

  return path;
}

export default function SettingsScreen() {
  const [vkToken, setVkToken] = useState("");
  const [groupId, setGroupId] = useState("");
  const [peerId, setPeerId] = useState("");
  const [uploadedDir, setUploadedDir] = useState(
    "/storage/emulated/0/Pictures/vkUploaded",
  );
  const [moveAfterUpload, setMoveAfterUpload] = useState(true);
  const [jsonInput, setJsonInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadedGroupId, setLoadedGroupId] = useState("");
  const [loadedPeerId, setLoadedPeerId] = useState("");

  useEffect(() => {
    loadSettings().then((s) => {
      setVkToken(s.vkToken);
      setGroupId(s.groupId);
      setPeerId(s.peerId);
      setUploadedDir(s.uploadedDir);
      setMoveAfterUpload(s.moveAfterUpload);
      setLoadedGroupId(s.groupId);
      setLoadedPeerId(s.peerId);
    });
  }, []);

  const handleImportJson = () => {
    let parsed: any;
    try {
      parsed = JSON.parse(jsonInput);
    } catch {
      Alert.alert("Ошибка", "Неверный формат JSON");
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      Alert.alert("Ошибка", "Неверный формат JSON");
      return;
    }

    const errors: string[] = [];

    if (parsed.VK_TOKEN) {
      setVkToken(String(parsed.VK_TOKEN).trim());
    }

    const rawGroupId = parsed.GROUP_ID;
    if (rawGroupId !== undefined && String(rawGroupId).trim() !== "") {
      try {
        setGroupId(sanitizeGroupId(String(rawGroupId)));
      } catch (e: any) {
        errors.push(`GROUP_ID: ${e?.message ?? String(e)}`);
      }
    }

    const rawPeerId = parsed.PEER_ID;
    if (rawPeerId !== undefined && String(rawPeerId).trim() !== "") {
      try {
        setPeerId(sanitizePeerId(String(rawPeerId)));
      } catch (e: any) {
        errors.push(`PEER_ID: ${e?.message ?? String(e)}`);
      }
    }

    const rawUploadedDir = parsed.UPLOADED_DIR;
    if (rawUploadedDir !== undefined && String(rawUploadedDir).trim() !== "") {
      try {
        setUploadedDir(sanitizeUploadedDir(String(rawUploadedDir)));
      } catch (e: any) {
        // Невалидный путь не подставляем: остаётся прежнее значение (S-01).
        errors.push(`UPLOADED_DIR: ${e?.message ?? String(e)}`);
      }
    }

    setJsonInput("");

    if (errors.length) {
      Alert.alert(
        "Проверь данные",
        `${errors.join("\n\n")}\n\nНевалидные значения не подставлены.`,
      );
      return;
    }

    Alert.alert(
      "Готово",
      "Данные подставлены. Нажми «Сохранить и проверить VK».",
    );
  };

  /** Подтверждение получателя: файлы уйдут именно в этот диалог (S-01). */
  const confirmPeer = async (token: string, peer: string) => {
    const label = await fetchPeerLabel(token, Number(peer));
    return new Promise<boolean>((resolve) => {
      Alert.alert(
        "Подтверди получателя",
        `Файлы будут отправляться в диалог: ${label ?? "неизвестный диалог"} (peer_id: ${peer}). Сохранить?`,
        [
          { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
          { text: "Сохранить", onPress: () => resolve(true) },
        ],
        // Закрытие диалога «Назад»/тапом мимо не должно подвешивать UI.
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    });
  };

  const handleSaveAndTest = async () => {
    const cleanToken = vkToken.trim();
    if (!cleanToken) {
      Alert.alert("Внимание", "Укажи VK_TOKEN");
      return;
    }

    // Ручной ввод проходит ту же проверку, что и импорт JSON (S-01).
    let cleanGroupId: string;
    let cleanPeerId: string;
    let cleanUploadedDir: string;
    try {
      cleanGroupId = sanitizeGroupId(groupId);
      cleanPeerId = sanitizePeerId(peerId);
      cleanUploadedDir = sanitizeUploadedDir(uploadedDir);
    } catch (e: any) {
      Alert.alert("Проверь данные", e?.message ?? String(e));
      return;
    }
    // Показываем пользователю нормализованные значения.
    setGroupId(cleanGroupId);
    setUploadedDir(cleanUploadedDir);

    setBusy(true);
    try {
      // Токен и сообщество проверяем ВСЕГДА, даже если peer_id уже заполнен,
      // иначе «проверка» ничего не проверяет (S-06).
      const group = await fetchGroupInfo(cleanToken, cleanGroupId);

      let resolvedPeer = cleanPeerId;
      if (resolvedPeer) {
        // Ручной или изменившийся peer_id подтверждаем у пользователя.
        if (resolvedPeer !== loadedPeerId) {
          const confirmed = await confirmPeer(cleanToken, resolvedPeer);
          if (!confirmed) return;
        }
      } else {
        const detected = await detectPeerId(cleanToken);
        resolvedPeer = String(detected);
        setPeerId(resolvedPeer);
      }

      const chatChanged =
        cleanGroupId !== loadedGroupId || resolvedPeer !== loadedPeerId;
      await saveSettings({
        vkToken: cleanToken,
        groupId: cleanGroupId,
        peerId: resolvedPeer,
        uploadedDir: cleanUploadedDir,
        moveAfterUpload,
      });

      // Открытая группа публикует документы в разделе «Документы» сообщества.
      const openGroupWarning = group.isClosed
        ? ""
        : `\n\n⚠️ Группа «${group.name}» открытая: загруженные документы видны в разделе «Документы» сообщества по ссылке. Рекомендуется закрытая группа.`;

      if (chatChanged) {
        // Очередь недоотправленных вложений принадлежала старому чату —
        // её нельзя отправлять в новый диалог (B-08).
        await clearPendingChat();
        await clearCloudDocs();
        setLoadedGroupId(cleanGroupId);
        setLoadedPeerId(resolvedPeer);
        Alert.alert(
          "Chat settings changed",
          `Cloud index and pending upload queue were reset. Please run sync on the Cloud tab.\n\nСообщество: ${group.name} (id ${group.id})\npeer_id = ${resolvedPeer}${openGroupWarning}`,
        );
      } else {
        Alert.alert(
          "Успех",
          `Настройки сохранены!\nСообщество: ${group.name} (id ${group.id})\npeer_id = ${resolvedPeer}${openGroupWarning}`,
        );
      }
    } catch (e: any) {
      Alert.alert("Ошибка VK API", e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const openAllFilesPermission = async () => {
    try {
      const apiLevel = Number(Platform.Version) || 0;
      if (apiLevel < 30) {
        // Android 7–10: обычные runtime-разрешения на чтение и запись.
        const res = await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
          PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
        ]);
        const readRes =
          res[PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE];
        const writeRes =
          res[PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE];
        const granted =
          readRes === PermissionsAndroid.RESULTS.GRANTED &&
          writeRes === PermissionsAndroid.RESULTS.GRANTED;
        if (granted) return;

        const blocked =
          readRes === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN ||
          writeRes === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN;
        if (blocked) {
          // Системный диалог больше не появится — только настройки.
          await Linking.openSettings();
          return;
        }
        Alert.alert(
          "Нет доступа к памяти",
          "Разрешите доступ к файлам в настройках приложения.",
          [
            { text: "Отмена", style: "cancel" },
            {
              text: "Настройки",
              onPress: () => {
                void Linking.openSettings();
              },
            },
          ],
        );
        return;
      }

      // Android 13+: просим только фото/видео, без лишнего READ_MEDIA_AUDIO.
      await MediaLibrary.requestPermissionsAsync(false, ["photo", "video"]);

      try {
        await IntentLauncher.startActivityAsync(
          IntentLauncher.ActivityAction.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
          { data: `package:${APP_PACKAGE}` },
        );
      } catch {
        try {
          await IntentLauncher.startActivityAsync(
            IntentLauncher.ActivityAction.MANAGE_ALL_FILES_ACCESS_PERMISSION,
          );
        } catch {
          await Linking.openSettings();
        }
      }
    } catch (e: any) {
      Alert.alert("Ошибка", e?.message ?? String(e));
    }
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.section}>Быстрый импорт из config.json</Text>
      <Text style={styles.label}>
        Вставка скрыта: токен из JSON не отображается на экране (S-04)
      </Text>
      <TextInput
        style={styles.input}
        value={jsonInput}
        onChangeText={setJsonInput}
        placeholder="Вставь текст config.json целиком..."
        placeholderTextColor="#6b7688"
        secureTextEntry={true}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        importantForAutofill="no"
        autoComplete="off"
        textContentType="none"
      />
      <Pressable style={styles.btnSecondary} onPress={handleImportJson}>
        <Text style={styles.btnText}>Заполнить из JSON</Text>
      </Pressable>

      <Text style={styles.section}>VK API</Text>
      <Text style={styles.label}>Токен сообщества (VK_TOKEN)</Text>
      <TextInput
        style={styles.input}
        value={vkToken}
        onChangeText={setVkToken}
        placeholder="vk1.a...."
        placeholderTextColor="#6b7688"
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        importantForAutofill="no"
        autoComplete="off"
        textContentType="none"
      />

      <Text style={styles.label}>ID группы (только цифры)</Text>
      <TextInput
        style={styles.input}
        value={groupId}
        onChangeText={setGroupId}
        keyboardType="numeric"
        placeholder="123456789"
        placeholderTextColor="#6b7688"
      />

      <Text style={styles.label}>
        peer_id диалога (определится сам, если пусто)
      </Text>
      <TextInput
        style={styles.input}
        value={peerId}
        onChangeText={setPeerId}
        keyboardType="numeric"
        placeholder="Автоопределение"
        placeholderTextColor="#6b7688"
      />

      <Text style={styles.section}>Файлы на телефоне</Text>
      <Text style={styles.label}>Папка для уже загруженных файлов</Text>
      <TextInput
        style={styles.input}
        value={uploadedDir}
        onChangeText={setUploadedDir}
        placeholderTextColor="#6b7688"
      />

      <View style={styles.row}>
        <Text style={styles.label}>Перемещать файл после выгрузки</Text>
        <Switch value={moveAfterUpload} onValueChange={setMoveAfterUpload} />
      </View>

      <Pressable
        style={[styles.btnPrimary, busy && { opacity: 0.6 }]}
        onPress={handleSaveAndTest}
        disabled={busy}
      >
        <Text style={styles.btnText}>
          {busy ? "Проверяю..." : "Сохранить и проверить VK"}
        </Text>
      </Pressable>

      <Pressable style={styles.btnSecondary} onPress={openAllFilesPermission}>
        <Text style={styles.btnText}>Выдать доступ к памяти телефона</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0e1116" },
  content: { padding: 16, gap: 10, paddingBottom: 40 },
  section: { color: "#4ea1ff", fontSize: 15, fontWeight: "700", marginTop: 12 },
  label: { color: "#c2cbd6", fontSize: 13 },
  input: {
    backgroundColor: "#171c26",
    color: "#f0f4f8",
    borderWidth: 1,
    borderColor: "#262e3d",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginVertical: 6,
  },
  btnPrimary: {
    backgroundColor: "#2d7ff9",
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
    marginTop: 8,
  },
  btnSecondary: {
    backgroundColor: "#1e2633",
    padding: 12,
    borderRadius: 10,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#2f3a4d",
  },
  btnText: { color: "#fff", fontWeight: "600", fontSize: 14 },
});
