#!/bin/zsh
# Boot the Pharos simulator, (re)install the last build, launch the app, and
# unstick the simulator's locationd (which otherwise freezes the app on a
# black screen). Usage:  .claude/scripts/run-ios-sim.sh [--build]
#   --build  rebuild web bundle + native app first (~1-3 min incremental)
set -e
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
DEV="Pharos iPhone 17 Pro (iOS 26.4)"
REPO="${0:A:h:h:h}"
DD=~/Library/Developer/Xcode/DerivedData/Pharos-sim
APP=$DD/Build/Products/Debug-iphonesimulator/App.app
# Resolve by UDID: a name-only -destination defaults to OS:latest (iOS 27),
# which doesn't match our iOS 26.4 device.
UDID=$(xcrun simctl list devices | grep -F "$DEV (" | grep -oE '[0-9A-F-]{36}' | head -1)
[[ -n "$UDID" ]] || { echo "Simulator '$DEV' not found (see .claude/docs/ios-build.md)"; exit 1; }

if [[ "$1" == "--build" ]]; then
  (cd "$REPO/app" && npm run build && npx cap copy ios)
  (cd "$REPO/app/ios/App" && xcodebuild -workspace App.xcworkspace -scheme App -configuration Debug \
    -destination "platform=iOS Simulator,id=$UDID" \
    -derivedDataPath $DD -clonedSourcePackagesDirPath $DD/SourcePackages \
    -skipMacroValidation -skipPackagePluginValidation \
    CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= \
    IPHONEOS_DEPLOYMENT_TARGET=17.0 build -quiet)
fi

echo "Booting $DEV ..."
xcrun simctl boot "$DEV" 2>/dev/null || true
xcrun simctl bootstatus "$DEV" >/dev/null
open /Applications/Xcode.app/Contents/Applications/DeviceHub.app
xcrun simctl install "$DEV" "$APP"
xcrun simctl spawn "$DEV" launchctl kickstart -k system/com.apple.locationd 2>/dev/null || true
sleep 2
xcrun simctl location "$DEV" set 40.7812,-73.9665   # Central Park
xcrun simctl launch --terminate-running-process "$DEV" org.pharos.app
echo "Pharos launched. If the screen stays black >10s, run:"
echo "  DEVELOPER_DIR=$DEVELOPER_DIR xcrun simctl spawn \"$DEV\" launchctl kickstart -k system/com.apple.locationd"
