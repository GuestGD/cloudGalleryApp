import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { initDb } from "../lib/db";

/**
 * Открывает базу и сообщает результат через колбэки. Без базы приложение
 * неработоспособно, поэтому ошибка показывается экраном с повтором (B-10).
 */
function openDatabase(
  onReady: () => void,
  onError: (message: string) => void,
): void {
  initDb()
    .then(onReady)
    .catch((error: any) => {
      if (__DEV__) {
        console.error("initDb failed:", error);
      }
      onError(error?.message ?? String(error));
    });
}

export default function RootLayout() {
  const [ready, setReady] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);

  useEffect(() => {
    openDatabase(
      () => setReady(true),
      (message) => setDbError(message),
    );
  }, []);

  const retry = () => {
    setDbError(null);
    setReady(false);
    openDatabase(
      () => setReady(true),
      (message) => setDbError(message),
    );
  };

  if (dbError) {
    return (
      <View style={styles.center}>
        <Text style={styles.errTitle}>Не удалось открыть базу данных</Text>
        <Text style={styles.errText}>{dbError}</Text>
        <Pressable style={styles.retryBtn} onPress={retry}>
          <Text style={styles.retryTxt}>Повторить</Text>
        </Pressable>
      </View>
    );
  }

  if (!ready) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#4ea1ff" />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar style="light" />
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: "#141820" },
            headerTintColor: "#f0f4f8",
            contentStyle: { backgroundColor: "#0e1116" },
          }}
        >
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen
            name="viewer"
            options={{
              title: "Просмотр",
              presentation: "fullScreenModal",
              headerStyle: { backgroundColor: "#000" },
            }}
          />
        </Stack>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    backgroundColor: "#0e1116",
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
    gap: 12,
  },
  errTitle: {
    color: "#f0f4f8",
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
  },
  errText: { color: "#8a96a8", fontSize: 13, textAlign: "center" },
  retryBtn: {
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 8,
  },
  retryTxt: { color: "#fff", fontSize: 14, fontWeight: "600" },
});
