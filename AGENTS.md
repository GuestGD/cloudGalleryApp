This is an Expo/React Native mobile application. Prioritize mobile-first patterns, performance, and cross-platform compatibility.

## Expo has changed — do not trust your training data

Expo ships breaking changes every SDK release. APIs you remember are likely renamed, moved, or removed. Before writing any code that touches an Expo, EAS, or React Native API:

1. Read the major version of the `expo` package in `package.json`.
2. Fetch the matching versioned docs: `https://docs.expo.dev/versions/v<major>.0.0/`
3. For anything else, fetch https://docs.expo.dev/llms.txt — an index of all Expo docs with corrections to common LLM misconceptions. Follow its links to the specific page you need; never answer from memory.

## Commands

```bash
npx expo install <package>  # ALWAYS use instead of npm/yarn/pnpm/bun add — resolves SDK-compatible versions
npx expo start              # start the dev server
npx expo lint               # lint
npx tsc --noEmit            # typecheck
npx expo-doctor             # diagnose dependency and config issues
npx expo install --fix      # fix incompatible package versions
```

Run lint and typecheck before declaring any task done.

## Navigation & Routing

- Use **Expo Router** for all navigation. Routes live in `src/app/` — every file there is a screen, `_layout.tsx` files define navigators. Keep non-route code (components, hooks, utils) outside `src/app/`.
- Import `Link`, `router`, and `useLocalSearchParams` from `expo-router`.
- Docs: https://docs.expo.dev/router/introduction.md

## Building with EAS

Use EAS to build, sign, and submit the app in the cloud (`eas build`, `eas submit`) and to ship over-the-air updates (`eas update`) — no local Xcode or Android Studio required. Run EAS CLI as `bunx eas-cli <command>` in Bun projects, or `npx eas-cli@latest <command>` otherwise; substitute that for bare `eas` in docs examples.
Docs: https://docs.expo.dev/eas/index.md

## Package Manager

- This project strictly uses **npm** (`package-lock.json` is present).
- Never use `bun`, `bunx`, `yarn`, or `pnpm`.
- Installing packages: ALWAYS use `npx expo install <package>` to resolve SDK-compatible versions.

## Environment & Terminal Rules (CRITICAL FOR WINDOWS)

- **Never use `start`, `start /B`, or background shell spawning**: In Windows/Git Bash, flags like `/B` are misparsed by `cmd.exe` as drive paths (`B:\`), triggering OS modal error dialogs that freeze the agent session permanently.
- **Never create temporary `.bat`, `.cmd`, `.ps1`, or `.sh` wrapper scripts**: Run all commands directly as single-line commands in the terminal.
- **Never redirect output to `nul` or `NUL`**: Commands like `> nul`, `2> nul`, or `> NUL` create an undeletable, locked NTFS device node file named `NUL` in the workspace root. Never suppress output via `nul`; let commands print normally or redirect to a named file (e.g., `temp_output.log`).
- **Never run full Android compilation (`assembleDebug`, `assembleRelease`, or `expo run:android`)**: Full APK compilation freezes agent sessions for minutes and corrupts Gradle caches. To verify native modules, Gradle syntax, and autolinking, ONLY run:

  ```bash
  cd android && ./gradlew tasks --console=plain
  ```

- **Cleanup**: Never leave scratch files (run-assemble.bat, diff.txt, temporary logs) behind. Verify they are deleted before finishing the task.
- **Avoid complex bash pipelines with unescaped special characters**: When searching for code or text using `grep`, `awk`, or `sed` in the terminal, never pass raw cyrillic strings or unescaped parentheses/brackets directly into complex inline one-liners. Instead, use simple file path checks, standard TypeScript/Expo commands, or wrap search patterns safely in single quotes without complex shell expansions.
- **Never concatenate independent commands without separators**: When running terminal commands, never chain separate tools (like `grep`, `cat`, `head`, `sed`) back-to-back without proper shell separators (`&&` or `;`). Each command must be isolated, or performed cleanly via proper file reads.
- **Never use stream-blocking terminal tools (`grep`, `sed`, `awk` interactively)**: Git Bash on Windows often fails to signal process termination back to the IDE, causing 300-second timeouts. Instead of grepping or streaming via terminal, use direct file reading tools or append `|| true` / run simple node scripts if text processing is strictly needed.
- **Never pipe build tools into `head` or `tail`**: Do not use pipes like `npx tsc --noEmit 2>&1 | head` or similar. It breaks stream closing in Git Bash on Windows and triggers 300-second timeouts. Run typecheck and lint commands directly without truncation:
  ```bash
  npx tsc --noEmit
  npx expo lint
  ```
