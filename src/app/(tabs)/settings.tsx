import * as Application from "expo-application";
import * as IntentLauncher from "expo-intent-launcher";
import * as MediaLibrary from "expo-media-library/legacy";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  clearCloudDocs,
  clearPendingChat,
  loadSettings,
  saveSettings,
} from "../../lib/db";
import { fetchGroupInfo, fetchPeerLabel } from "../../lib/vk";

/** Идентификатор пакета для системного диалога «Все файлы» (B-21). */
const APP_PACKAGE =
  Application.applicationId ?? "com.anonymous.CloudGalleryApp";

/** GROUP_ID — только цифры (ведущий «-» у id сообщества отбрасывается). */
export function sanitizeGroupId(raw: string): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) {
    throw new Error("ID группы должен содержать только цифры");
  }
  return digits;
}

/**
 * peer_id (ID пользователя ВК): обязательное целое положительное число.
 * Пустое значение, текст, отрицательные числа и лишние символы отклоняются (S-01).
 */
export function sanitizePeerId(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) {
    throw new Error("Укажи ID пользователя ВК (peer_id)");
  }
  if (!/^\d+$/.test(value)) {
    throw new Error("ID пользователя (peer_id) должен содержать только цифры");
  }
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error("ID пользователя (peer_id) должен быть положительным числом");
  }
  return String(num);
}

export default function SettingsScreen() {
  const [vkToken, setVkToken] = useState("");
  const [groupId, setGroupId] = useState("");
  const [peerId, setPeerId] = useState("");
  const [jsonInput, setJsonInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadedGroupId, setLoadedGroupId] = useState("");
  const [loadedPeerId, setLoadedPeerId] = useState("");

  useEffect(() => {
    let cancelled = false;
    loadSettings()
      .then((s) => {
        if (cancelled) return;
        setVkToken(s.vkToken);
        setGroupId(s.groupId);
        setPeerId(s.peerId);
        setLoadedGroupId(s.groupId);
        setLoadedPeerId(s.peerId);
      })
      .catch((error: any) => {
        if (!cancelled) {
          Alert.alert(
            "Ошибка загрузки настроек",
            error?.message ?? String(error),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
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
  const confirmPeer = async (
    token: string,
    peer: string,
    currentGroupId: string,
  ) => {
    const label = await fetchPeerLabel(token, Number(peer));
    const sameAsGroupNote =
      peer === currentGroupId
        ? "\n\n⚠️ Указанный ID совпадает с ID группы — убедись, что здесь введён именно цифровой ID твоей личной страницы ВК."
        : "";
    const recipientLine = label
      ? `Файлы будут отправляться пользователю/в диалог: ${label} (ID: ${peer}).`
      : `Не удалось получить имя получателя (ID: ${peer}). Проверь, что ID указан верно.`;

    return new Promise<boolean>((resolve) => {
      Alert.alert(
        "Подтверди получателя",
        `${recipientLine}${sameAsGroupNote}\n\nСохранить?`,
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
    try {
      cleanGroupId = sanitizeGroupId(groupId);
      cleanPeerId = sanitizePeerId(peerId);
    } catch (e: any) {
      Alert.alert("Проверь данные", e?.message ?? String(e));
      return;
    }
    // Показываем пользователю нормализованные значения.
    setGroupId(cleanGroupId);
    setPeerId(cleanPeerId);

    setBusy(true);
    try {
      // Токен и сообщество проверяем ВСЕГДА, даже если peer_id уже заполнен,
      // иначе «проверка» ничего не проверяет (S-06).
      const group = await fetchGroupInfo(cleanToken, cleanGroupId);

      // Новый или изменившийся peer_id обязательно подтверждаем по имени из VK.
      if (cleanPeerId !== loadedPeerId) {
        const confirmed = await confirmPeer(
          cleanToken,
          cleanPeerId,
          cleanGroupId,
        );
        if (!confirmed) return;
      }

      const resolvedPeer = cleanPeerId;
      const chatChanged =
        cleanGroupId !== loadedGroupId || resolvedPeer !== loadedPeerId;
      await saveSettings({
        vkToken: cleanToken,
        groupId: cleanGroupId,
        peerId: resolvedPeer,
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
      // Оборачиваем в отдельный try/catch, чтобы сбой или отказ в медиатеке
      // не помешал открыть системный экран «Доступ ко всем файлам».
      try {
        await MediaLibrary.requestPermissionsAsync(false, ["photo", "video"]);
      } catch {}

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

  if (loading) {
    return (
      <View style={[styles.root, styles.loadingBox]}>
        <ActivityIndicator size="large" color="#4ea1ff" />
      </View>
    );
  }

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
        ID пользователя ВК (peer_id, обязателен — только цифры)
      </Text>
      <TextInput
        style={styles.input}
        value={peerId}
        onChangeText={setPeerId}
        keyboardType="numeric"
        placeholder="Например: 123456789"
        placeholderTextColor="#6b7688"
      />
      <Text style={styles.hint}>
        Укажи цифровой ID своей страницы ВК и напиши любое сообщение в ЛС группы.
      </Text>

      <Pressable
        style={[styles.btnPrimary, styles.btnRow, busy && { opacity: 0.6 }]}
        onPress={handleSaveAndTest}
        disabled={busy}
      >
        {busy ? <ActivityIndicator size="small" color="#fff" /> : null}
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
  hint: { color: "#7e8a9a", fontSize: 12, marginTop: -4 },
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
  btnPrimary: {
    backgroundColor: "#2d7ff9",
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
    marginTop: 8,
  },
  loadingBox: { justifyContent: "center", alignItems: "center" },
  btnRow: { flexDirection: "row", justifyContent: "center", gap: 8 },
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
