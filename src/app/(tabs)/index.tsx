import { FlashList } from "@shopify/flash-list";
import { Directory } from "expo-file-system";
import * as IntentLauncher from "expo-intent-launcher";
import * as MediaLibrary from "expo-media-library";
import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import {
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

export default function DeviceTabScreen() {
  const [folders, setFolders] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const readRoot = useCallback(async () => {
    try {
      if (Platform.OS === "android" && Number(Platform.Version) < 30) {
        const hasRead = await PermissionsAndroid.check(
          PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
        );
        const hasWrite = await PermissionsAndroid.check(
          PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
        );
        setStatus(`READ=${String(hasRead)} · WRITE=${String(hasWrite)}`);
      } else {
        setStatus(`API ${Platform.Version}`);
      }

      const root = new Directory("file:///storage/emulated/0");
      const items = root.list();
      setFolders(
        items.map((x) => `${x instanceof Directory ? "📁" : "📄"} ${x.name}`),
      );
      setError("");
    } catch (e: any) {
      setFolders([]);
      setError(e?.message ?? String(e));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      readRoot();
    }, [readRoot]),
  );

  const requestAccess = async () => {
    try {
      const apiLevel = Number(Platform.Version);

      if (apiLevel < 30) {
        const res = await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
          PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
        ]);
        const readRes =
          res[PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE];
        const writeRes =
          res[PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE];
        setStatus(`Запрос: READ=${readRes} · WRITE=${writeRes}`);

        if (readRes === PermissionsAndroid.RESULTS.GRANTED) {
          await MediaLibrary.requestPermissionsAsync().catch(() => {});
          await readRoot();
          return;
        }
        if (readRes === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
          await Linking.openSettings();
        }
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
      setError(e?.message ?? String(e));
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.bar}>
        <Text style={styles.title}>
          /storage/emulated/0 ({folders.length}) · API {Platform.Version}
        </Text>
        <Pressable style={styles.btn} onPress={requestAccess}>
          <Text style={styles.btnTxt}>Выдать доступ</Text>
        </Pressable>
      </View>
      {status ? <Text style={styles.status}>{status}</Text> : null}
      {error ? <Text style={styles.err}>{error}</Text> : null}
      <FlashList
        data={folders}
        keyExtractor={(item) => item}
        renderItem={({ item }) => <Text style={styles.row}>{item}</Text>}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0e1116", padding: 12 },
  bar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  title: { color: "#f0f4f8", fontWeight: "700", fontSize: 14, flex: 1 },
  btn: {
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  btnTxt: { color: "#fff", fontSize: 13, fontWeight: "600" },
  status: { color: "#7cc4ff", fontSize: 12, marginBottom: 6 },
  err: { color: "#ff7878", marginBottom: 8 },
  row: {
    color: "#d5dde6",
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: "#1b212c",
  },
});
