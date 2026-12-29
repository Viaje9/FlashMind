#!/bin/bash
# 在 Mac 上選擇已安裝的 iPhone 模擬器，也可用 SIMULATOR_ID 指定。
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v xcodebuild >/dev/null 2>&1; then
    echo '需要 Mac、Xcode 16 以上與 iOS 17 以上的模擬器。' >&2
    exit 1
fi
id=${SIMULATOR_ID:-}
if [[ -z "$id" ]]; then
    id=$(xcrun simctl list devices available -j | /usr/bin/python3 -c '
import sys,json
devices=json.load(sys.stdin)["devices"]
choices=[]
for runtime, group in devices.items():
    if ".iOS-" not in runtime:
        continue
    version=tuple(map(int,runtime.split(".iOS-")[-1].split("-")))
    if version[0] < 17:
        continue
    for device in group:
        if "iPhone" in device.get("deviceTypeIdentifier", device["name"]):
            choices.append((device["state"] == "Booted",version,device["udid"]))
if choices:
    print(max(choices)[2])
')
fi
if [[ -z "$id" ]]; then
    echo '請先在 Xcode 的平台設定安裝 iOS 17 或更新版的 iPhone 模擬器。' >&2
    exit 1
fi
xcodebuild -project FlashMind.xcodeproj -scheme FlashMind -configuration Debug \
    -destination "platform=iOS Simulator,id=$id" -parallel-testing-enabled NO test
xcodebuild -project FlashMind.xcodeproj -scheme FlashMind -configuration Release \
    -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
