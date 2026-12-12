# Running Pharos on the iOS Simulator

Verified working 2026-10-11 on macOS 27 / **Xcode 27.0** with an **iOS 26.4** simulator,
with **zero source changes** (only command-line overrides).

The repo lives at `~/Developer/Pharos` (not iCloud-synced). If a build ever fails with
duplicate symbols, look for iCloud conflict copies first: `find . -name '* [0-9].*'`.

## Toolchain requirements
- Full Xcode (27.0 used). If `xcode-select -p` points at CommandLineTools and you can't sudo,
  prefix every command with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- **iOS 26.x simulator runtime** — NOT iOS 27 (see pitfalls). Install:
  `xcodebuild -downloadPlatform iOS -buildVersion 26.4` (~7.5 GB).
- Metal Toolchain (MLX compiles shaders): `xcodebuild -downloadComponent MetalToolchain` (~840 MB).
- CocoaPods: `brew install cocoapods` (system Ruby 2.6 too old).
- Node (nvm v24 works).
- In Xcode 27 the Simulator GUI is **DeviceHub.app**:
  `open /Applications/Xcode.app/Contents/Applications/DeviceHub.app`

## Quick start (after one-time setup below is done)
`.claude/scripts/run-ios-sim.sh` — boots the sim, installs last build, unsticks locationd, sets
Central Park location, launches. Add `--build` to rebuild web + native first.

## Steps
```bash
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
cd app && npm install && npm run build && npx cap sync ios      # dist -> ios, pod install

# one-time: create an iOS 26.4 device
xcrun simctl create "Pharos iPhone 17 Pro (iOS 26.4)" \
  com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-4
xcrun simctl boot "Pharos iPhone 17 Pro (iOS 26.4)"   # first boot ~8 min (locationd migration); be patient

cd ios/App
DD=~/Library/Developer/Xcode/DerivedData/Pharos-sim    # MUST be outside ~/Desktop (see pitfalls)
xcodebuild -workspace App.xcworkspace -scheme App -configuration Debug \
  -destination 'platform=iOS Simulator,name=Pharos iPhone 17 Pro (iOS 26.4)' \
  -derivedDataPath $DD -clonedSourcePackagesDirPath $DD/SourcePackages \
  -skipMacroValidation -skipPackagePluginValidation \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= \
  IPHONEOS_DEPLOYMENT_TARGET=17.0 build

D="Pharos iPhone 17 Pro (iOS 26.4)"
xcrun simctl install "$D" $DD/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl launch "$D" org.pharos.app
# If the screen stays black >10 s, locationd is hung (see pitfalls):
xcrun simctl spawn "$D" launchctl kickstart -k system/com.apple.locationd
xcrun simctl location "$D" set 40.7812,-73.9665    # Central Park
open /Applications/Xcode.app/Contents/Applications/DeviceHub.app
```
After web-only changes: `npm run build && npx cap copy ios`, then rebuild + reinstall.

## Pitfalls (each one was hit; all solved without code changes)
| Symptom | Cause | Fix |
|---|---|---|
| `Macro "MLXHuggingFaceMacros" must be enabled` | SPM macro trust prompt | `-skipMacroValidation -skipPackagePluginValidation` |
| `deployment target 14.0 ... supported 15.0 to 27.0` (Pods) | Xcode 27 dropped iOS 14 | `IPHONEOS_DEPLOYMENT_TARGET=17.0` |
| `cannot execute tool 'metal'` | Metal Toolchain not installed | `xcodebuild -downloadComponent MetalToolchain` |
| `Unable to resolve module dependency: 'SwiftSyntax'` | `-sdk iphonesimulator` forces host macro targets onto iOS SDK | don't pass `-sdk`; `-destination` is enough |
| iOS 27: `Application failed to launch: UIScene life cycle is required` | app uses legacy AppDelegate lifecycle (Capacitor 7, no `UIApplicationSceneManifest`) | run on an **iOS 26.x** runtime (only warns there) |
| SIGTRAP `Wearables.shared ... Call configure() before` (`WearablesError 0` / internalError) | built with `CODE_SIGNING_ALLOWED=NO` → no keychain for Meta DAT SDK; `GlassesFrameSource.ensureConfigured()` ignores configure failure then touches `.shared` | ad-hoc sign: `CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=` |
| CodeSign: `resource fork, Finder information, or similar detritus not allowed` | `~/Desktop` is iCloud-synced (File Provider xattrs) | `-derivedDataPath` outside Desktop |
| Black screen, app alive, no `[PathScout] registering` log | main thread blocked in Capacitor `GeolocationPlugin.load()` → sync XPC to a hung sim `locationd` | `simctl spawn <dev> launchctl kickstart -k system/com.apple.locationd` |
| `simctl` commands hang right after first boot | device still migrating data (`simctl bootstatus` shows "Waiting on Data Migration") | wait for bootstatus "Finished" before install/launch/location |

## Simulator behavior / expectations
- No compass/camera; GPS only via `simctl location`. Heading never arrives.
- PathScout models DO load (Core ML + ONNX) but no camera frames; VPS, Meta glasses, describer unavailable.
- Debug JS: Safari > Develop > (simulator) > Pharos.
- Network calls go to Fly.io backends (`pharos-osrm`, `pharos-overpass`, `pharos-nl`); first call may be slow (cold start).
