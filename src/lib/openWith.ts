import { Platform } from "react-native";
import * as IntentLauncher from "expo-intent-launcher";
import { getNativeOpenWithModule } from "./nativeOpenWith";

/**
 * Выводит системный список приложений для открытия файла (Android Chooser).
 * Сначала пробует локальный нативный модуль OpenWith (Intent.createChooser);
 * если модуль ещё не вшит в APК — фолбэк на ACTION_VIEW через expo-intent-launcher.
 */
export async function openFileWithChooser(
  contentUri: string,
  mimeType: string,
  title: string,
): Promise<void> {
  if (Platform.OS !== "android") return;

  const native = getNativeOpenWithModule();
  if (native) {
    await native.openWithChooserAsync(contentUri, mimeType, title);
    return;
  }

  await IntentLauncher.startActivityAsync("android.intent.action.VIEW", {
    data: contentUri,
    type: mimeType,
    flags: 1, // Intent.FLAG_GRANT_READ_URI_PERMISSION
  });
}