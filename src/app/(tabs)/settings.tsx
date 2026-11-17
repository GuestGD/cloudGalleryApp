import * as IntentLauncher from "expo-intent-launcher";
import * as MediaLibrary from "expo-media-library";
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
import { loadSettings, saveSettings, clearCloudDocs } from "../../lib/db";
import { detectPeerId } from "../../lib/vk";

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
    try {
      const parsed = JSON.parse(jsonInput);
      if (parsed.VK_TOKEN) setVkToken(String(parsed.VK_TOKEN));
      if (parsed.GROUP_ID) setGroupId(String(parsed.GROUP_ID).replace("-", ""));
      if (parsed.PEER_ID) setPeerId(String(parsed.PEER_ID));
      if (parsed.UPLOADED_DIR) {
        setUploadedDir(
          String(parsed.UPLOADED_DIR).replace("/sdcard", "/storage/emulated/0"),
        );
      }
      setJsonInput("");
      Alert.alert(
        "Готово",
        "Данные подставлены. Нажми «Сохранить и проверить VK».",
      );
    } catch {
      Alert.alert("Ошибка", "Неверный формат JSON");
    }
  };

  const handleSaveAndTest = async () => {
    const cleanToken = vkToken.trim();
    if (!cleanToken || !groupId.trim()) {
      Alert.alert("Внимание", "Укажи VK_TOKEN и GROUP_ID");
      return;
    }
    setBusy(true);
    try {
      let resolvedPeer = peerId.trim();
      if (!resolvedPeer) {
        const detected = await detectPeerId(cleanToken);
        resolvedPeer = String(detected);
        setPeerId(resolvedPeer);
      }
      const chatChanged =
        groupId !== loadedGroupId || resolvedPeer !== loadedPeerId;
      await saveSettings({
        vkToken: cleanToken,
        groupId,
        peerId: resolvedPeer,
        uploadedDir,
        moveAfterUpload,
      });
      if (chatChanged) {
        await clearCloudDocs();
        setLoadedGroupId(groupId);
        setLoadedPeerId(resolvedPeer);
        Alert.alert(
          "Chat settings changed",
          "Cloud index was reset. Please run sync on the Cloud tab.",
        );
      } else {
        Alert.alert("Успех", `Настройки сохранены!\npeer_id = ${resolvedPeer}`);
      }
    } catch (e: any) {
      Alert.alert("Ошибка VK API", e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const openAllFilesPermission = async () => {
    try {
      if (Number(Platform.Version) < 30) {
        await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
          PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
        ]);
        return;
      }
      await MediaLibrary.requestPermissionsAsync();
      try {
        await IntentLauncher.startActivityAsync(
          IntentLauncher.ActivityAction.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
          { data: "package:com.anonymous.CloudGalleryApp" },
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
      <TextInput
        style={[styles.input, styles.multiline]}
        value={jsonInput}
        onChangeText={setJsonInput}
        placeholder="Вставь текст config.json целиком..."
        placeholderTextColor="#6b7688"
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        importantForAutofill="no"
        autoComplete="off"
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
  multiline: { minHeight: 70, textAlignVertical: "top" },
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
