# Shipping Pharos to TestFlight (iOS)

Findings from repo history (2026-10-13). No CI exists (no `.github/`, no fastlane): uploads are
**manual, from a developer's Mac**, and **branch-independent** — TestFlight only sees the uploaded
binary, never git.

## How the previous developer (arikanev) did it
- Works on feature branch `origin/claude/corner-first-only`; merges to `main` via PRs later.
  Builds **32 and 33 were uploaded from that branch** while `main` still says 31.
- Per upload, one commit bumping `CURRENT_PROJECT_VERSION` in `app/ios/App/App.xcodeproj/project.pbxproj`
  (2 places: Debug + Release), message like "...; build 33".
  `Info.plist` reads `$(CURRENT_PROJECT_VERSION)` (commit 0514148), `MARKETING_VERSION` stays 1.0.
- Archive + upload via CLI using `app/ios/App/ExportOptions.plist`
  (`method=app-store-connect`, `destination=upload`, team `JG5P9U7ZNQ`, uses the Apple ID signed into Xcode).
- That branch also has Info.plist changes not on main (commit 48fab8a: Meta glasses registration
  config + ARCore API key). main has `MetaAppID = 0`.

## Prerequisites for a new developer
1. Membership in Apple Developer team **JG5P9U7ZNQ** (App Store Connect role App Manager or Admin
   to upload), and that Apple ID added in Xcode > Settings > Accounts.
2. App record `org.pharos.app` already exists in App Store Connect (owned by that team).
3. Next build number > highest ever uploaded (check App Store Connect > TestFlight; ≥ 34 as of
   2026-10-13). Coordinate with other uploaders — duplicate numbers are rejected.

## Commands (from a feature branch)
```bash
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
cd app && npm ci && npm run build && npx cap sync ios
# bump build number (commit this on the feature branch)
sed -i '' 's/CURRENT_PROJECT_VERSION = [0-9]*;/CURRENT_PROJECT_VERSION = 34;/' ios/App/App.xcodeproj/project.pbxproj
cd ios/App
AR=~/Library/Developer/Xcode/Archives/Pharos-34.xcarchive    # outside iCloud Desktop!
xcodebuild -workspace App.xcworkspace -scheme App -configuration Release \
  -destination 'generic/platform=iOS' -archivePath $AR \
  -derivedDataPath ~/Library/Developer/Xcode/DerivedData/Pharos-release \
  -skipMacroValidation -skipPackagePluginValidation -allowProvisioningUpdates \
  IPHONEOS_DEPLOYMENT_TARGET=17.0 archive
xcodebuild -exportArchive -archivePath $AR -exportOptionsPlist ExportOptions.plist \
  -exportPath /tmp/pharos-export -allowProvisioningUpdates
```
Or GUI: open `App.xcworkspace`, Product > Archive, Organizer > Distribute App > TestFlight.

## Known risks
- App Manager role alone is NOT enough to sign: Xcode > Settings > Apple Accounts > team must show
  ✓ "Certificates, Identifiers & Profiles" (Admin ticks it in App Store Connect > Users and Access).
  Without it the team is missing from the Signing Team dropdown and xcodebuild says
  "No Account for Team JG5P9U7ZNQ".
- Opening the project in Xcode 27 can rewrite project.pbxproj ("Update to recommended settings",
  ENABLE_USER_SCRIPT_SANDBOXING, objectVersion 54) or blank DEVELOPMENT_TEAM via the Team dropdown.
  Check `git diff app/ios/App/App.xcodeproj/project.pbxproj` before committing; only the build number should change.
- **Xcode 27 / iOS 27 SDK**: app lacks UIScene lifecycle; iOS 27 simulator refused to launch a
  27-SDK build. A TestFlight build made with Xcode 27 will likely not launch on iOS 27 devices.
  Previous uploads were presumably built with Xcode 26. Verify on a device before sharing.
- ~/Desktop is iCloud-synced → codesign "detritus" errors; keep archives/DerivedData in ~/Library.
- Pods target iOS 14 → Xcode 27 needs `IPHONEOS_DEPLOYMENT_TARGET=17.0` override (see ios-build.md).
