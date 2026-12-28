set -e
mkdir -p "$ANDROID_AVD_HOME/ink.avd"
echo "path=$ANDROID_AVD_HOME/ink.avd
target=android-35" > "$ANDROID_AVD_HOME/ink.ini"
cat >"$ANDROID_AVD_HOME/ink.avd/config.ini" <<END
AvdId=ink
abi.type=x86_64
hw.cpu.arch=x86_64
hw.cpu.ncore=4
hw.ramSize=3072
hw.lcd.width=1080
hw.lcd.height=2160
hw.lcd.density=440
hw.keyboard=yes
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader_indirect
hw.audioInput=no
hw.audioOutput=no
disk.dataPartition.size=4096M
image.sysdir.1=system-images/android-35/default/x86_64/
tag.id=default
tag.display=Default
END
