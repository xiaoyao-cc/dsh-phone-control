# 手工打包 APK（不需要 Gradle）
# 前置：JDK 17+，Android SDK 含 platforms;android-35 与 build-tools;35.0.0
param(
    [string]$SdkRoot = "$env:LOCALAPPDATA\Android\Sdk",
    [string]$OutDir = "",
    [string]$VersionName = "1.3",
    [int]$VersionCode = 4
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $PSScriptRoot
$android = Join-Path $here "android"
if (-not $OutDir) { $OutDir = Join-Path $here "build" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$bt = Join-Path $SdkRoot "build-tools\35.0.0"
$jar = Join-Path $SdkRoot "platforms\android-35\android.jar"
foreach ($p in @($bt, $jar)) { if (-not (Test-Path $p)) { throw "缺少 SDK 组件: $p" } }

$env:JAVA_HOME = if ($env:JAVA_HOME) { $env:JAVA_HOME } else { (Get-Command java).Source | Split-Path -Parent | Split-Path -Parent }
$env:Path = "$env:JAVA_HOME\bin;" + $env:Path

Push-Location $android
try {
    Write-Host "==> aapt2 compile"
    & "$bt\aapt2.exe" compile --dir res -o "$OutDir\compiled.zip"
    if ($LASTEXITCODE -ne 0) { throw "aapt2 compile 失败" }

    Write-Host "==> aapt2 link"
    & "$bt\aapt2.exe" link -o "$OutDir\base.apk" -I $jar --manifest AndroidManifest.xml `
        -R "$OutDir\compiled.zip" --min-sdk-version 26 --target-sdk-version 35 `
        --version-code $VersionCode --version-name $VersionName
    if ($LASTEXITCODE -ne 0) { throw "aapt2 link 失败" }

    Write-Host "==> javac"
    New-Item -ItemType Directory -Force -Path "$OutDir\classes" | Out-Null
    & javac -source 8 -target 8 -bootclasspath $jar -d "$OutDir\classes" src\com\dsh\mobile\MainActivity.java
    if ($LASTEXITCODE -ne 0) { throw "javac 失败" }

    Write-Host "==> d8"
    New-Item -ItemType Directory -Force -Path "$OutDir\dex" | Out-Null
    $classes = Get-ChildItem "$OutDir\classes\com\dsh\mobile\*.class" | ForEach-Object { $_.FullName }
    & "$bt\d8.bat" --lib $jar --min-api 26 --output "$OutDir\dex" $classes
    if ($LASTEXITCODE -ne 0) { throw "d8 失败" }

    Write-Host "==> 打包 dex"
    Copy-Item "$OutDir\base.apk" "$OutDir\work.apk" -Force
    & jar uf "$OutDir\work.apk" -C "$OutDir\dex" classes.dex | Out-Null

    Write-Host "==> zipalign"
    & "$bt\zipalign.exe" -f -p 4 "$OutDir\work.apk" "$OutDir\aligned.apk"
    if ($LASTEXITCODE -ne 0) { throw "zipalign 失败" }

    Write-Host "==> 签名"
    $ks = Join-Path $here "debug.keystore"
    if (-not (Test-Path $ks)) {
        & keytool -genkeypair -keystore $ks -storepass android -keypass android `
            -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 `
            -dname "CN=Android Debug,O=Android,C=US"
    }
    & "$bt\apksigner.bat" sign --ks $ks --ks-pass pass:android --key-pass pass:android `
        --out (Join-Path $here "DSH-Mobile.apk") "$OutDir\aligned.apk"
    if ($LASTEXITCODE -ne 0) { throw "apksigner 失败" }

    Write-Host ""
    Write-Host "完成: $(Join-Path $here 'DSH-Mobile.apk')"
} finally {
    Pop-Location
}
