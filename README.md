# CloudGalleryApp

**CloudGalleryApp** is an Expo / React Native mobile gallery client for **VK (VKontakte) cloud**. It lets you browse photos and videos stored both on your Android device and in VK messages/documents, download cloud files to your phone, upload local files to VK, and manage them — all from a single app.

The project targets **Android** (a pre-generated `android/` folder is included) and is built with **Expo SDK**, **React Native**, **React**, **TypeScript**, and **Expo Router** with typed routes. |

### Technical highlights

- **Local DB:** `expo-sqlite` (`vkcloud.db`) — caches cloud docs, settings, and pending-chat rows.
- **Files:** `expo-file-system`, `expo-media-library` (album `vkCloud`, legacy FS for resumable downloads).
- **Media:** `expo-image` (thumbnails), `expo-video` (playback), `expo-intent-launcher` (storage permission intent).
- **UI:** `react-native-reanimated` + `react-native-gesture-handler` (zoom/pan), `@shopify/flash-list` (long lists), `react-native-safe-area-context`, `expo-status-bar`, `expo-glass-effect`, `expo-symbols`, `expo-system-ui`.
- **Navigation:** `expo-router` (stack + tabs), routes in `src/app/`.
- **Concurrency:** bounded worker pool (`runPool`) and a mutex (`createMutex`) for parallel downloads/album creation without duplicates.
- **VK API:** raw `fetch` to `api.vk.com/method/` (v 5.131), flood-control error handling, doc URL/preview extraction, tag parsing (`#tag`).

## Quick start

### 1. Prerequisites

- **Node.js** (LTS) — the repo uses **bun** if `bun.lock` is present; otherwise npm works.
- **JDK 17** (Android requires it for the Gradle build).
- **Android SDK** with `ANDROID_HOME` / `ANDROID_SDK_ROOT` set.
- An **Android device** with **USB debugging** enabled, connected via USB, and visible to `adb devices`.

### 2. Install dependencies

```bash
bun install
# or: npm install
```

### 3. Run in dev mode on Android via USB

The project already contains a generated `android/` folder, so you can run a development build directly on the device:

```bash
bun run android
# same as: npx expo run:android
# or:      expo run:android
```

What happens:

1. Metro bundler starts.
2. Gradle builds a **debug** APK.
3. The app is installed and launched on the connected USB device.

If the device isn't detected, run `adb devices` and make sure USB debugging is authorized on the phone. On first run you may also need to allow the computer for ADB.

> Because the app uses native modules (sqlite, media-library, file-system, video, image…), **Expo Go is not enough** — a real dev build via `expo run:android` (or an EAS development build) is required.

### 4. First-run setup

1. Open the app → ** Settings **.
2. Fill in:
   - **VK_TOKEN** — a VK community/service access token.
   - **GROUP_ID** — digits only.
   - **peer_id** — leave empty for auto-detection (uses `messages.getConversations`).
   - **Downloaded files folder** — default `/storage/emulated/0/Pictures/vkUploaded`.
3. Tap **Storage permission** to grant storage permissions (Android 10+ opens the system "All files access" screen).
4. Tap **Save and check VK** to save settings and verify the VK connection.

### 5. Build a release APK (installable file)

Since `android/` is present, you can build locally with Gradle:

```bash
cd android
./gradlew assembleRelease
```

The APK will be at:

```
android/app/build/outputs/apk/release/app-release.apk
```

Install it on the phone:

```bash
adb install -r android/app/build/outputs/apk/release/app-release.apk
```

**Notes:**

- The project is configured to sign **release** builds with the included `debug` keystore (`android/app/build.gradle`), so `assembleRelease` produces an installable APK out of the box. For Play Store publishing, generate your own keystore and configure `signingConfigs.release`.
- `minifyEnabled` / R8 shrinking is on for release (`android.enableMinifyInReleaseBuilds=true` in `gradle.properties`).
- Supported architectures: `armeabi-v7a, arm64-v8a, x86, x86_64`. To build one arch only:
  ```bash
  ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
  ```

### Cloud / OTA build (EAS)

If you prefer not to build locally, use [EAS](https://docs.expo.dev/eas/index.md):

```bash
npx eas-cli build --platform android --profile development   # dev client
npx eas-cli build --platform android --profile release       # release APK/AAB
```

No local Android Studio needed; the `.apk` (or `.aab`) can be downloaded from the EAS dashboard and installed via `adb install`.

## Project structure

```
src/app/                    # Expo Router routes (screens)
├── _layout.tsx             # Root stack + dev loading
├── viewer.tsx              # Full-screen media viewer (zoom, video, delete)
└── (tabs)/                 # Bottom tabs
    ├── _layout.tsx         # Tab navigator (Device / Cloud / Settings)
    ├── index.tsx           # "Устройство" — local files + VK upload
    ├── cloud.tsx           # "Облако" — VK cloud sync + download
    └── settings.tsx        # "Настройки" — VK token, permissions, JSON import
src/lib/
├── db.ts                   # expo-sqlite: settings, cloud_docs, pending_chat
├── vk.ts                   # VK API client (docs, history, sync, delete, tags)
├── downloads.ts            # Resumable downloads → Pictures/vkCloud + MediaLibrary album
├── viewerStore.ts          # In-memory viewer session (items + initial index)
└── concurrency.ts          # runPool (bounded parallelism) + mutex
android/                    # Pre-generated native Android project (Gradle)
assets/                     # Icons, splash images
plugins/                    # withStorageAccess (sets requestLegacyExternalStorage)
```

## Available scripts

| Script             | Purpose                                                          |
| ------------------ | ---------------------------------------------------------------- |
| `bun start`        | Start Expo dev server                                            |
| `bun run android`  | Build & run debug app on Android USB device (`expo run:android`) |
| `bun run web`      | Start Expo web                                                   |
| `bun run lint`     | Run Expo linter                                                  |
| `bun run ptd`      | `ptd-cli src src.txt` (dependency tree dump)                     |
| `npx tsc --noEmit` | TypeScript typecheck                                             |

## Troubleshooting

- **Device not showing in `adb devices`**: enable "USB debugging" in Developer options on the phone, unlock the screen, and authorize the computer when prompted.
- **`expo run:android` fails on first Gradle sync**: make sure `JAVA_HOME` points to JDK 17 and `ANDROID_HOME` is set. You may need to run `cd android && ./gradlew --stop` then retry.
- **Downloads don't appear**: files are saved to `/storage/emulated/0/Pictures/vkCloud` and the MediaLibrary `vkCloud` album. Some phone OEM gallery apps need a rescan to show new files.
- **Sync shows 0 items**: check `VK_TOKEN`/`GROUP_ID` in Settings, make sure the community has messages, and that `peer_id` points to a dialog with document attachments.
- **Type check before committing**: `npx tsc --noEmit` and `bun run lint`.
