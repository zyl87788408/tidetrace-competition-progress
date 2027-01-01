import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const versions = JSON.parse(read('packaging/windows/versions.json'));
const packageJson = JSON.parse(read('package.json'));
const modelManifest = JSON.parse(read('windows_tool/model-manifest.json'));
const globalJson = JSON.parse(read('global.json'));
// Windows checkout may convert LF to CRLF even though the hash lock is
// otherwise byte-stable. Normalize line endings before parsing entries.
const lockText = read('packaging/windows/requirements-win.lock').replaceAll('\r\n', '\n');
const buildScript = read('packaging/windows/build.ps1');
const acceptanceScript = read('packaging/windows/acceptance.ps1');
const installerDefinition = read('packaging/windows/TideTrace.iss');
const workflow = read('.github/workflows/windows-build.yml');
const desktopProject = read('desktop/TideTrace.Desktop/TideTrace.Desktop.csproj');
const desktopProgram = read('desktop/TideTrace.Desktop/Program.cs');
const worker = read('windows_tool/worker.py');

test('Windows build inputs are pinned to the same version and model as the product', () => {
  assert.equal(versions.schemaVersion, 1);
  assert.equal(versions.node.version, '24.24.0');
  assert.equal(versions.python.version, '3.12.10');
  assert.equal(versions.dotnet.sdkMajor, 10);
  assert.equal(versions.dotnet.globalJsonVersion, '10.0.100');
  assert.equal(versions.dotnet.rollForward, 'latestFeature');
  assert.equal(versions.dotnet.targetFramework, 'net10.0-windows');
  assert.equal(globalJson.sdk.version, versions.dotnet.globalJsonVersion);
  assert.equal(globalJson.sdk.rollForward, versions.dotnet.rollForward);
  assert.equal(globalJson.sdk.allowPrerelease, false);
  assert.equal(versions.model.sha256, modelManifest.sha256);
  assert.equal(modelManifest.filename, 'dinov2-small.onnx');
  assert.equal(versions.onnxRuntimeLicense.version, '1.32.0');
  assert.equal(versions.innoSetup.chineseLanguage.name, 'ChineseSimplified');
  assert.equal(
    versions.innoSetup.chineseLanguage.upstreamRevision,
    versions.innoSetup.license.upstreamRevision
  );

  for (const key of ['node', 'python', 'webView2Runtime', 'vcRedist', 'modelLicense', 'onnxRuntimeLicense']) {
    assert.match(versions[key].url, /^https:\/\//, `${key}.url must use HTTPS`);
    assert.match(versions[key].sha256, /^[0-9a-f]{64}$/i, `${key}.sha256 must be a SHA-256`);
  }
  for (const input of [versions.innoSetup.chineseLanguage, versions.innoSetup.license]) {
    assert.match(input.url, /^https:\/\/raw\.githubusercontent\.com\/jrsoftware\/issrc\/[0-9a-f]{40}\//);
    assert.ok(input.url.includes(`/${input.upstreamRevision}/`));
    assert.match(input.sha256, /^[0-9a-f]{64}$/i);
    assert.ok(Number.isSafeInteger(input.bytes) && input.bytes > 0);
  }
  for (const key of ['webView2Runtime', 'vcRedist']) {
    assert.ok(Number.isSafeInteger(versions[key].bytes) && versions[key].bytes > 0);
  }

  const expectedModelHash = new RegExp(versions.model.sha256, 'i');
  assert.match(desktopProgram, expectedModelHash);
  assert.match(worker, expectedModelHash);
  assert.match(worker, /EXPECTED_MODEL_BYTES = 88_513_997/);
  const workerHashCheckAt = worker.indexOf('self.model_sha256 = sha256_file(model_path)');
  const onnxSessionAt = worker.indexOf('self.session = ort.InferenceSession(');
  assert.ok(
    workerHashCheckAt > 0 && onnxSessionAt > workerHashCheckAt,
    'the Worker must verify pinned model bytes before ONNX Runtime parses the file'
  );
  assert.match(
    desktopProgram.replaceAll('_', ''),
    new RegExp(`ExpectedModelBytes = ${modelManifest.sizeBytes}`)
  );
  assert.match(desktopProject, new RegExp(`<Version>${packageJson.version.replaceAll('.', '\\.')}</Version>`));
  assert.match(
    desktopProject,
    new RegExp(`<TargetFramework>${versions.dotnet.targetFramework.replaceAll('.', '\\.')}</TargetFramework>`)
  );
  assert.match(desktopProject, new RegExp(`Version="${versions.webView2Sdk.replaceAll('.', '\\.')}"`));
  assert.match(installerDefinition, new RegExp(`#define MyAppVersion "${packageJson.version.replaceAll('.', '\\.')}"`));
  assert.match(workflow, new RegExp(`dotnet-version: "${versions.dotnet.sdkMajor}\\.0\\.x"`));
  assert.match(workflow, new RegExp(`choco install innosetup --version=${versions.innoSetup.ciPinnedVersion.replaceAll('.', '\\.')}`));
  for (const [action, pin] of [
    ['actions/checkout', '3d3c42e5aac5ba805825da76410c181273ba90b1'],
    ['actions/setup-node', '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce'],
    ['actions/setup-python', '6d4fd22b20465ccc0f7354476588e8df7c9ca0e0'],
    ['actions/setup-dotnet', '0f4a354dd5547a28c70b7853dbd95d5b67886e73'],
    ['actions/upload-artifact', 'cf430e030ddbb5b0abf93d22962f4752f3646cd9']
  ]) {
    assert.ok(
      workflow.includes(`${action}@${pin}`),
      `${action} must be pinned to the reviewed release commit`
    );
  }
  assert.doesNotMatch(workflow, /uses:\s*actions\/[^@\s]+@v\d+/i, 'workflow actions must not use mutable major-version tags');
  assert.match(workflow, /persist-credentials:\s*false/, 'checkout credentials must not persist in the build workspace');
});

test('offline Python dependency closure is complete and hash-locked', () => {
  const entries = [...lockText.matchAll(
    /^([A-Za-z0-9_.-]+)==([^\s\\]+)\s*\\\n\s+--hash=sha256:([0-9a-f]{64})$/gm
  )];
  assert.equal(entries.length, 11);
  assert.equal(new Set(entries.map((entry) => entry[1].toLowerCase())).size, entries.length);
  assert.deepEqual(
    new Set(entries.map((entry) => entry[1].toLowerCase())),
    new Set([
      'certifi',
      'charset-normalizer',
      'flatbuffers',
      'idna',
      'numpy',
      'onnxruntime',
      'packaging',
      'pillow',
      'protobuf',
      'requests',
      'urllib3'
    ])
  );
  assert.ok(!/^-\s|^git\+|^https?:/m.test(lockText), 'lock file must not contain unpinned requirements');
  assert.equal((buildScript.match(/pip download[^\r\n]*--require-hashes/g) || []).length, 1);
  assert.equal((buildScript.match(/pip install[^\r\n]*--require-hashes/g) || []).length, 1);
  assert.match(buildScript, /--only-binary=:all:/);
  assert.match(buildScript, /pip install[^\r\n]*--no-index[^\r\n]*--find-links \$wheelhouse/);
});

test('Windows build and installer retain the self-contained runtime, model and notices', () => {
  for (const relativePath of [
    'packaging/windows/build-windows.cmd',
    'packaging/windows/build.ps1',
    'packaging/windows/acceptance-windows.cmd',
    'packaging/windows/acceptance.ps1',
    'packaging/windows/TideTrace.iss',
    'packaging/windows/THIRD_PARTY_NOTICES.txt',
    'packaging/windows/requirements-win.lock',
    'desktop/TideTrace.Desktop/Program.cs',
    'desktop/TideTrace.Desktop/TideTrace.Desktop.csproj',
    '.github/workflows/windows-build.yml'
  ]) {
    assert.ok(fs.statSync(path.join(root, relativePath)).isFile(), `${relativePath} must exist`);
  }

  assert.match(buildScript, /versions\.vcRedist\.url/);
  assert.match(buildScript, /runtime\\VC_redist\.x64\.exe/);
  assert.match(buildScript, /versions\.onnxRuntimeLicense\.url/);
  assert.match(buildScript, /versions\.dotnet\.sdkMajor/);
  assert.match(buildScript, /onnxruntime = \$versions\.onnxRuntimeLicense\.version/);
  assert.match(buildScript, /dotnetTargetFramework = \$versions\.dotnet\.targetFramework/);
  assert.match(buildScript, /globalJsonPath = Join-Path \$repoRoot "global\.json"/);
  assert.match(buildScript, /Push-Location -LiteralPath \$repoRoot/);
  assert.match(buildScript, /Publishing TideTrace\.exe[\s\S]*Push-Location -LiteralPath \$repoRoot/);
  const dotnetVersionProbeAt = buildScript.indexOf('(& $dotnet --version');
  for (const variable of [
    '$env:DOTNET_NOLOGO = "1"',
    '$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"',
    '$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = "1"',
    '$env:DOTNET_CLI_UI_LANGUAGE = "en"'
  ]) {
    const settingAt = buildScript.indexOf(variable);
    assert.ok(
      settingAt > 0 && settingAt < dotnetVersionProbeAt,
      `${variable} must be set before dotnet --version is parsed`
    );
  }
  assert.match(
    buildScript,
    /Get-InnoSetupCompilerVersion \$Iscc/,
    'Inno Setup compiler version must be resolved through its installed metadata'
  );
  assert.match(
    buildScript,
    /Inno Setup Compiler|Uninstall\\\*/,
    'Inno Setup version detection must inspect the uninstall registry when ISCC.exe reports 0.0.0.0'
  );
  assert.match(buildScript, /Copy-RequiredLicenseFile \$nodeLicense\.FullName/);
  assert.match(buildScript, /Copy-RequiredLicenseFile \$pythonLicense\.FullName/);
  assert.match(buildScript, /versions\.innoSetup\.chineseLanguage\.url/);
  assert.match(buildScript, /versions\.innoSetup\.chineseLanguage\.sha256/);
  assert.match(buildScript, /Copy-RequiredLicenseFile \$innoSetupLicense/);
  assert.match(buildScript, /Copy-RequiredLicenseFile \$onnxRuntimeLicense/);
  assert.match(buildScript, /Copy-RequiredLicenseFile \$modelLicense/);
  assert.match(buildScript, /Copy-RequiredLicenseFile \(Join-Path \$dotnetRoot "LICENSE\.txt"\)/);
  assert.match(buildScript, /\$env:NUGET_PACKAGES/);
  assert.match(buildScript, /webViewNoticeCount -lt 1/);
  assert.match(buildScript, /dotnet publish[^\r\n]*--self-contained true/);
  assert.match(buildScript, /\$portableZip = Join-Path \$releaseDir "TideTrace-Portable-x64\.zip"/);
  assert.match(buildScript, /Compress-Archive[^\r\n]*\$portableZip/);
  assert.match(buildScript, /TideTrace-Setup-x64\.exe/);
  assert.match(buildScript, /sha256 = \(Get-FileHash/);
  assert.match(buildScript, /Set-Content -LiteralPath \(Join-Path \$releaseDir "windows-build-info\.json"\)/);
  const invalidateOldManifestAt = buildScript.indexOf('Remove-Item -LiteralPath $outputInfo');
  const copyArtifactsAt = buildScript.indexOf('foreach ($artifact in @($buildInfo.artifacts))');
  const publishManifestAt = buildScript.indexOf('Copy-Item -LiteralPath (Join-Path $releaseDir "windows-build-info.json")');
  assert.ok(
    invalidateOldManifestAt > 0
      && copyArtifactsAt > invalidateOldManifestAt
      && publishManifestAt > copyArtifactsAt,
    'the old manifest must be invalidated first and the new manifest published last'
  );
  assert.match(installerDefinition, /DefaultDirName=\{autopf\}\\TideTrace/);
  assert.match(installerDefinition, /PrivilegesRequired=admin/);
  assert.match(installerDefinition, /MessagesFile: "\{#LanguageFileDir\}\\ChineseSimplified\.isl"/);
  assert.doesNotMatch(installerDefinition, /compiler:Languages\\ChineseSimplified\.isl/);
  assert.match(buildScript, /"\/DLanguageFileDir=\$languageDir"/);
  assert.doesNotMatch(
    installerDefinition,
    /function NeedsWebView2\(\): Boolean;\s*const/,
    'Inno Pascal Script does not support a local const section'
  );
  assert.match(installerDefinition, /runtime\\VC_redist\.x64\.exe/);
  assert.match(installerDefinition, /runtime\\MicrosoftEdgeWebView2RuntimeInstallerX64\.exe/);
  assert.match(installerDefinition, /Tasks: desktopicon/);
  assert.match(desktopProgram, /EnsureVCRuntimeAsync/);
  assert.match(desktopProgram, /Kill\(entireProcessTree: true\)/);
  assert.match(desktopProgram, /AppPaths\.DataRoot/);
  for (const file of [
    'README.md',
    'ARCHITECTURE.md',
    'docs/WINDOWS_DESKTOP.md',
    'docs/OPEN_SOURCE_LICENSES.md',
    'packaging/windows/THIRD_PARTY_NOTICES.txt'
  ]) {
    assert.ok(read(file).includes('.NET 10'), `${file} must document the supported .NET 10 runtime`);
  }
  for (const file of [
    'README.md',
    'ARCHITECTURE.md',
    'packaging/windows/THIRD_PARTY_NOTICES.txt'
  ]) {
    assert.ok(!read(file).includes('.NET 8'), `${file} must not advertise the out-of-support .NET 8 runtime`);
  }
});

test('Windows acceptance script enforces traceability and does not turn missing evidence into a pass', () => {
  assert.ok(!/^\s*\/\//m.test(acceptanceScript), 'PowerShell comments must not use //');
  assert.ok(!/^\s*\/\//m.test(buildScript), 'PowerShell comments must not use //');

  for (const requiredFragment of [
    'Resolve-InputPath',
    'ConvertTo-QuotedProcessArgument',
    'PreviousSha256',
    'ExpectedScalePercent',
    'RequireOffline',
    'windows-build-info.json',
    'singleInstanceActivatedExisting',
    'windowStateMemory',
    'gracefulServerShutdown',
    'Wait-ProcessIdsGone',
    'real_image_onnxruntime_inference',
    'noCallerSuppliedVectors',
    'uninstall_preserves_user_data',
    'portable_launch_and_worker',
    'overallStatus = if ($failedCount -gt 0) { "failed" } elseif ($untestedCount -gt 0) { "incomplete" } else { "passed" }',
    'if ($untestedCount -gt 0) { exit 2 }'
  ]) {
    assert.ok(acceptanceScript.includes(requiredFragment), `acceptance.ps1 must contain ${requiredFragment}`);
  }
  assert.match(acceptanceScript, /Acceptance was stopped before running an unverified package/);
  assert.match(
    acceptanceScript,
    /Assert-Artifact \$selectedPath \$manifestArtifact\.sha256 \$manifestArtifact\.bytes/,
    'the exact installer or portable path selected for execution must be checked against the manifest'
  );
  assert.match(
    acceptanceScript,
    /GetFileName\(\$selectedPath\) -ne \$requiredFile/,
    'a same-hash file under a different release name must not be accepted'
  );
  assert.match(acceptanceScript, /When -PreviousInstaller is supplied, -PreviousSha256 is required/);
  assert.match(acceptanceScript, /Real-image inference report is incomplete/);
  assert.match(acceptanceScript, /Physical adapters in Up state/);
  assert.match(acceptanceScript, /server_shutdown_graceful/);
  assert.match(acceptanceScript, /Remove-Item -LiteralPath \$script:acceptanceMarkerPath/);
});

test('source control cannot disguise a source archive as a Windows installer', () => {
  const outputs = path.join(root, 'outputs/windows');
  if (fs.existsSync(outputs)) {
    const infoPath = path.join(outputs, 'windows-build-info.json');
    const installerPath = path.join(outputs, 'TideTrace-Setup-x64.exe');
    const portablePath = path.join(outputs, 'TideTrace-Portable-x64.zip');
    if (fs.existsSync(installerPath) || fs.existsSync(portablePath)) {
      assert.ok(fs.existsSync(infoPath), 'built Windows artifacts must have windows-build-info.json');
      const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
      for (const artifact of info.artifacts) {
        const candidate = path.join(outputs, artifact.file);
        assert.ok(fs.existsSync(candidate), `${artifact.file} must exist`);
        assert.equal(fs.statSync(candidate).size, artifact.bytes);
        assert.equal(sha256(candidate), String(artifact.sha256).toLowerCase());
      }
    }
  }

  if (fs.existsSync(path.join(root, '.git'))) {
    const tracked = fs.readFileSync(path.join(root, '.git/index'), { encoding: 'latin1' });
    assert.ok(!tracked.includes('TideTrace-Setup-x64.exe'));
    assert.ok(!tracked.includes('TideTrace-Portable-x64.zip'));
    assert.ok(!tracked.includes('dinov2-small.onnx'));
  }
});
