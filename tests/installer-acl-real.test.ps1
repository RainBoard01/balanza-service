# Windows PowerShell 5.1. Exercises the real ACL adapters and decisions on a fresh folder under
# $env:TEMP only. It never targets an installation folder and never uses services or the registry.
# Creating folders owned by Administrators needs elevation; without it those tests print SKIP and the rest still runs.
$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\build\service-lifecycle.ps1"
foreach ($name in 'service adapters', 'security adapters', 'lifecycle decisions') {
    $block = [regex]::Match($source, "(?s)# Begin $name(.*?)# End $name").Groups[1].Value
    if (!$block) { throw "Missing block: $name" }
    . ([scriptblock]::Create($block))
}
function Write-LifecycleLog($Message) { }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$me = $identity.User.Value
function Assert-True($Condition, $Message) { if (!$Condition) { throw "FAIL: $Message" } }
function Expect-Code($expected, [scriptblock]$Operation) {
    try { & $Operation; $actual = 0 } catch { $actual = Get-FailureCode $_ }
    Assert-True ($actual -eq $expected) "expected code $expected, got $actual"
}
function Add-Rule($Path, $Sid, $Rights) {
    $item = Get-Item -LiteralPath $Path -Force
    $acl = $item.GetAccessControl()
    $inherit = if ($item.PSIsContainer) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]$Sid, $Rights, $inherit, 'None', 'Allow'))
    $item.SetAccessControl($acl)
}
function Get-Snapshot($Path) {
    foreach ($item in Get-TreeItems $Path) {
        $item.FullName.Substring($Path.Length) + '|' + $item.GetAccessControl().GetSecurityDescriptorSddlForm('Access')
    }
}
# Removes the link name itself, never what it points to: a directory link (junction or symlink) with RemoveDirectory, a file link or hard link with DeleteFile.
function Remove-Link($Path) {
    if ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::Directory) { [IO.Directory]::Delete($Path) } else { [IO.File]::Delete($Path) }
}
function Get-Rules($Path) {
    (Get-Item -LiteralPath $Path -Force).GetAccessControl().GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
}

$work = Join-Path $env:TEMP ('balanza-acl-' + [guid]::NewGuid().ToString('N'))
Assert-True ($work.StartsWith($env:TEMP, [StringComparison]::OrdinalIgnoreCase)) 'work folder outside TEMP'
# The final path of the work folder (no 8.3 names): the helper compares it with what the handle resolves to.
New-Item -ItemType Directory -Path $work | Out-Null
$pinned = Open-PinnedDirectory $work $false
try { $work = (Read-PinnedIdentity $pinned).Final } finally { $pinned.Dispose() }
# T8b: Fresh and Upgrade create the agent folder; here it is a scratch path, never %ProgramData%\TrazamarAgent.
$AgentDir = Join-Path $work 'TrazamarAgent'
Assert-True ($AgentDir.StartsWith("$work\")) 'agent folder outside the work folder'
$app = "$work\install"
$outside = "$work\outside"
try {
    New-Item -ItemType Directory -Path $app, $outside | Out-Null
    Add-Rule $app 'S-1-5-11' 'Modify'    # authenticated users: the inherited station condition
    foreach ($dir in "$app\logs", "$app\app\src", "$app\app\logs") { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    foreach ($file in "$app\node.exe", "$app\app\src\index.js", "$app\logs\service.log", "$app\app\logs\error.log") { Set-Content -LiteralPath $file -Value 'x' }
    Set-Content -LiteralPath "$outside\sentinel.txt" -Value 'must not be visited'
    Add-Rule "$app\logs" 'S-1-1-0' 'FullControl'    # explicit everyone on logs

    Expect-Code 20 { Assert-SafeTree $app '' }
    Assert-True (@(Read-LinkedPaths $app).Count -eq 0) 'no links expected yet'
    Write-Output 'PASS unsafe inherited and explicit ACLs rejected'

    # Junction: reported, never traversed.
    cmd /c mklink /J "$app\link" "$outside" | Out-Null
    $links = @(Read-LinkedPaths $app)
    Assert-True ($links.Count -eq 1 -and $links[0] -eq "$app\link") 'junction child not reported'
    Assert-True (!(@(Get-TreeItems $app) | Where-Object { $_.FullName.StartsWith($outside) })) 'junction was traversed'
    Expect-Code 21 { Assert-NoLinks $app }
    [IO.Directory]::Delete("$app\link")
    cmd /c mklink /J "$work\ancestor" "$app" | Out-Null
    Expect-Code 21 { Assert-NoLinks "$work\ancestor" }
    [IO.Directory]::Delete("$work\ancestor")
    Assert-True (Test-Path -LiteralPath "$outside\sentinel.txt") 'junction target was modified'
    Write-Output 'PASS junction child and linked ancestor refused without traversal'

    # Hard link: refused before anything changes; the outside file keeps its owner and DACL.
    function Get-Descriptor($Path) { (Get-Item -LiteralPath $Path -Force).GetAccessControl().GetSecurityDescriptorSddlForm('Access,Owner') }
    function Read-ServiceCode { 1060 }    # no service registered: the fresh-install path, nothing is queried
    Set-Content -LiteralPath "$outside\victim.txt" -Value 'outside'
    $victim = Get-Descriptor "$outside\victim.txt"
    $rootBefore = Get-Descriptor $app
    cmd /c mklink /H "$app\app\src\hard.txt" "$outside\victim.txt" | Out-Null
    Assert-True (@(Read-HardLinkedPaths $app) -contains "$app\app\src\hard.txt") 'hard link not detected'
    Expect-Code 21 { Assert-NoLinks $app }
    Expect-Code 21 { Invoke-Lifecycle 'Prepare' $app "$work\bk" }
    Assert-True ($victim -eq (Get-Descriptor "$outside\victim.txt")) 'outside file owner or DACL changed'
    Assert-True ($rootBefore -eq (Get-Descriptor $app)) 'install root ACL changed before the refusal'
    Remove-Item -LiteralPath "$app\app\src\hard.txt"
    Assert-True (Test-Path -LiteralPath "$outside\victim.txt") 'outside file was removed'
    Assert-True (@(Read-HardLinkedPaths $app).Count -eq 0) 'hard links remain after cleanup'
    Expect-Code 32 { Get-InstallRoot 'C:\' }
    Write-Output 'PASS hard link refused, outside file untouched, drive root refused'

    # Fake service and SCM: the helper's decisions and handle adapters run for real on folders under $work.
    $svc = @{ Code = 0; Status = 'Running'; Mode = 'Auto'; Starts = 0 }
    function Read-ServiceCode { $svc.Code }
    function Read-Registration($Key, $Name) { @{ ImagePath = "`"$script:station\nssm.exe`""; Application = "$script:station\node.exe"; AppDirectory = "$script:station\app"; ObjectName = '.\svc' }[$Name] }
    function Resolve-ServiceSid($Account) { $me }
    function Stop-RegisteredService { $svc.Status = 'Stopped' }
    function Stop-ServiceForRollback { $svc.Status = 'Stopped' }
    function Invoke-Nssm { if ($args[0] -eq 'start') { $svc.Status = 'Running'; $svc.Starts++ } }
    function Disable-ServiceStart { $svc.Mode = 'Disabled' }
    function Enable-ServiceStart { $svc.Mode = 'Auto' }
    function Read-ServiceStartMode { $svc.Mode }
    function Confirm-Running { Assert-True ($svc.Status -eq 'Running') 'service not running' }
    function Read-ServiceStatus { $svc.Status }
    function Wait-HealthInterval { }
    function Wait-MoveRetry { }
    function Read-ServiceHealth($Root) { [pscustomobject]@{ Status = 'Running'; Child = '1:1'; Listening = $null } }
    function Throws([scriptblock]$Operation) { try { & $Operation } catch { return $true }; return $false }
    function Run($Phase, $Path, $Backup = "$work\bk") {
        try { Invoke-Lifecycle $Phase $Path $Backup } catch { Get-FailureCode $_ }
    }
    function Use-Station($Path, $Code = 0) { $script:station = $Path; $svc.Code = $Code; $svc.Status = 'Running'; $svc.Mode = 'Auto'; $svc.Starts = 0 }
    # The real station: Authenticated Users inherit Modify on the root.
    function New-Station($Path, $Config = '{"server":{"port":1337}}') {
        New-Item -ItemType Directory -Path "$Path\app\src", "$Path\app\node_modules", "$Path\logs" | Out-Null
        Add-Rule $Path 'S-1-5-11' 'Modify'
        foreach ($file in 'node.exe', 'nssm.exe', 'service-lifecycle.ps1', 'app\src\a.js', 'app\node_modules\a.js', 'logs\service.log') { Set-Content -LiteralPath "$Path\$file" -Value 'old' }
        Set-Content -LiteralPath "$Path\app\config.json" -Value $Config -Encoding ASCII
        Use-Station $Path
        $Path
    }
    function Get-Key($Path) { (Read-NodeIdentity $Path).Key }
    function Get-Names($Path, $Pattern) { @(Get-ChildItem -LiteralPath (Split-Path -Parent $Path) -Force -Directory | Where-Object { $_.FullName -like "$Path$Pattern" }) }
    # Victim outside every tree, with a distinctive DACL: SDDL, SHA-256, length, attributes, link count and listing must not change.
    Set-Content -LiteralPath "$outside\victim.txt" -Value 'victim'
    Add-Rule "$outside\victim.txt" 'S-1-5-32-559' 'Read'
    Add-Rule $outside 'S-1-5-32-559' 'Read'
    $sections = if ($elevated) { 'All' } else { 'Access,Owner,Group' }
    function Get-Victim {
        $file = Get-Item -LiteralPath "$outside\victim.txt" -Force
        @($file.GetAccessControl().GetSecurityDescriptorSddlForm($sections), (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash, $file.Length, [string]$file.Attributes,
          [Balanza.NativeInstall]::LinkCount($file.FullName), (Get-Item -LiteralPath $outside -Force).GetAccessControl().GetSecurityDescriptorSddlForm($sections),
          ((Get-ChildItem -LiteralPath $outside -Force | ForEach-Object Name) -join ',')) -join "`n"
    }

    # Cleanup removes the link names themselves (file symlink, hard link, junction); the victim and the target folder stay intact.
    $victim = Get-Victim
    New-Item -ItemType Directory -Path "$work\links" | Out-Null
    cmd /c mklink /H "$work\links\hard.txt" "$outside\victim.txt" | Out-Null
    cmd /c mklink /J "$work\links\jct" "$outside" | Out-Null
    cmd /c mklink "$work\links\sym.txt" "$outside\victim.txt" | Out-Null
    Assert-True (@(Get-ChildItem -LiteralPath "$work\links" -Force).Count -ge 2) 'links not created'
    foreach ($link in @(Get-ChildItem -LiteralPath "$work\links" -Force)) { Remove-Link $link.FullName }
    Assert-True (!@(Get-ChildItem -LiteralPath "$work\links" -Force).Count) 'link names remain after cleanup'
    Assert-True ($victim -eq (Get-Victim)) 'link cleanup changed the victim or its folder'
    Write-Output 'PASS link cleanup removes the names, never the targets'

    # T-04 config.json attacks: every one is refused on the same handle that reads it; the victim never reaches a new tree.
    foreach ($attack in 'hard link', 'junction', 'too large', 'held for write') {
        $s = New-Station "$work\cfg"
        switch ($attack) {
            'hard link' { Remove-Item -LiteralPath "$s\app\config.json"; cmd /c mklink /H "$s\app\config.json" "$outside\victim.txt" | Out-Null }
            'junction' { Rename-Item -LiteralPath "$s\app" -NewName 'app-real'; New-Item -ItemType Directory "$outside\fake-app" -Force | Out-Null
                Set-Content -LiteralPath "$outside\fake-app\config.json" -Value 'victim'; cmd /c mklink /J "$s\app" "$outside\fake-app" | Out-Null }
            'too large' { [IO.File]::WriteAllBytes("$s\app\config.json", (New-Object byte[] 65537)) }
            'held for write' { $writer = [IO.File]::Open("$s\app\config.json", 'Open', 'Write', 'ReadWrite') }
        }
        $outsideBefore = Get-Victim
        Assert-True (Throws { Read-ConfigBytes $s }) "config.json accepted: $attack"
        if ($elevated) {
            $key = Get-Key $s
            Assert-True ((Run 'Prepare' $s) -eq 37) "code 37 expected: $attack"
            Assert-True ((Get-Key $s) -eq $key -and !(Get-Names $s '.old-*').Count -and $svc.Status -eq 'Running') "something moved: $attack"
        }
        Assert-True ($outsideBefore -eq (Get-Victim)) "victim changed: $attack"
        if ($writer) { $writer.Dispose(); $writer = $null }
        foreach ($link in @(Read-LinkedPaths $s | Where-Object { $_.StartsWith($s) -and $_ -ne $s })) { Remove-Link $link }
        Remove-Item -LiteralPath $s -Recurse -Force
    }
    Write-Output 'PASS config.json hard link, junction in path, oversize and held-for-write refused'

    # AG-04b health probe: host, port and config parsing, and a real loopback listener.
    New-Item -ItemType Directory -Path "$work\health\app" | Out-Null
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $listener.Start(); $port = $listener.LocalEndpoint.Port
    foreach ($case in @(@('"127.0.0.1"', $port, $port), @('"0.0.0.0"', $port, $port), @('""', $port, $port), @('"example.com"', $port, 0), @('"127.0.0.1"', 0, 0), @('"127.0.0.1"', 70000, 0), @('"127.0.0.1"', '"x"', 0))) {
        Set-Content -LiteralPath "$work\health\app\config.json" -Value ('{"server":{"host":' + $case[0] + ',"port":' + $case[1] + '}}')
        Assert-True ((Read-ServicePort "$work\health") -eq $case[2]) "port parsing: $case"
    }
    Set-Content -LiteralPath "$work\health\app\config.json" -Value ('{"server":{"port":' + $port + '}}')
    Assert-True ((Read-ServicePort "$work\health") -eq $port) 'host omitted'
    Set-Content -LiteralPath "$work\health\app\config.json" -Value 'not json'
    Assert-True ((Read-ServicePort "$work\health") -eq 0 -and (Read-ServicePort "$work\missing") -eq 0) 'invalid or missing config'
    Assert-True (Test-LoopbackPort $port) 'listening port not seen'
    $listener.Stop()
    Assert-True (!(Test-LoopbackPort $port)) 'closed port reported open'
    Write-Output 'PASS health probe port parsing and loopback connection'

    if (!$elevated) { Write-Output 'SKIP migration, marker and strict-create tests (not elevated: owner Administrators cannot be set)' }
    else {
        # T-01 legacy tree with a hard link, a junction and a symlink: the migration succeeds and the new tree is exactly the manifest.
        $s = New-Station "$work\t01"
        cmd /c mklink /H "$s\app\src\hard.txt" "$outside\victim.txt" | Out-Null
        cmd /c mklink /J "$s\app\jct" "$outside" | Out-Null
        cmd /c mklink "$s\app\sym.txt" "$outside\victim.txt" | Out-Null
        $victim = Get-Victim; $key = Get-Key $s
        Assert-True ((Run 'Prepare' $s) -eq 11) 'migration code 11'
        Assert-True (((Get-ChildItem -LiteralPath $s -Recurse -Force | ForEach-Object { $_.FullName.Substring($s.Length + 1) } | Sort-Object) -join ',') -eq 'app,app\config.json,app\logs,logs') 'new tree is not the manifest'
        Assert-True (!@(Read-LinkedPaths $s).Count -and !@(Read-HardLinkedPaths $s).Count) 'new tree has links'
        Assert-SafeTree $s $me
        Assert-True ($victim -eq (Get-Victim)) 'victim changed by the migration'
        $old = @(Get-Names $s '.old-*'); Assert-True ($old.Count -eq 1 -and (Test-Path -LiteralPath "$($old[0].FullName)\app\src\hard.txt") -and $key -eq (Get-Key $old[0].FullName)) 'old tree not kept'
        Assert-True ((Get-Content -Raw -LiteralPath "$s\app\config.json") -eq (Get-Content -Raw -LiteralPath "$($old[0].FullName)\app\config.json") -and $svc.Status -eq 'Stopped') 'config copy or service state'
        Assert-True (Test-MarkerMatch $s "$work\bk") 'marker not written'
        $mine = @(Get-Rules "$s\logs" | Where-Object { $_.IdentityReference.Value -eq $me })
        Assert-True ($mine.Count -ge 1 -and (([int]$mine[0].FileSystemRights -band (-bnot 0x1301BF)) -eq 0)) 'service account is not limited to Modify on logs'
        Write-Output 'PASS migration of a tree with hard link, junction and symlink; victim and manifest checked'

        # T-06 marker match: an in-place upgrade writes no security descriptor, renames nothing and keeps the root FileId.
        foreach ($file in 'node.exe', 'nssm.exe', 'service-lifecycle.ps1') { Set-Content -LiteralPath "$s\$file" -Value 'new' }
        foreach ($dir in "$s\app\src", "$s\app\node_modules") { New-Item -ItemType Directory -Path $dir | Out-Null; Set-Content -LiteralPath "$dir\a.js" -Value 'new' }
        Assert-True ((Run 'Upgrade' $s) -eq 0) 'upgrade commits the migration'
        $snapshot = (Get-Snapshot $s) -join "`n"; $key = Get-Key $s; $siblings = @(Get-ChildItem -LiteralPath $work -Directory).Count
        Use-Station $s
        Assert-True ((Run 'Prepare' $s) -eq 0) 'fast path code 0'
        Assert-True ($snapshot -eq ((Get-Snapshot $s) -join "`n") -and $key -eq (Get-Key $s) -and $siblings -eq @(Get-ChildItem -LiteralPath $work -Directory).Count) 'fast path changed security or the folder'
        Assert-True (Test-Path -LiteralPath "$work\bk\files\READY") 'binary backup missing'
        Write-Output 'PASS marker fast path: no security write, no rename, same FileId'

        # T-07 no marker, planted DLL under a safe ACL: it still migrates and the DLL stays in .old.
        $s = "$work\t07"; New-ProtectedRoot $s; New-Item -ItemType Directory -Path "$s\app" | Out-Null
        Set-Content -LiteralPath "$s\app\config.json" -Value '{}'; Set-Content -LiteralPath "$s\app\evil.dll" -Value 'planted'
        Use-Station $s; Assert-True ((Run 'Prepare' $s) -eq 11) 'unmarked safe tree must migrate'
        Assert-True (!(Test-Path -LiteralPath "$s\app\evil.dll") -and (Test-Path -LiteralPath "$((Get-Names $s '.old-*')[0].FullName)\app\evil.dll")) 'planted DLL in the new tree'
        Write-Output 'PASS unmarked tree migrates, planted DLL left in .old'

        # T-05 a program holding the root as working directory blocks the rename: nothing moves, the service keeps running.
        $s = New-Station "$work\t05"; $key = Get-Key $s
        $holder = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList "/k cd /d `"$s`"" -WindowStyle Hidden -PassThru
        try { Start-Sleep -Milliseconds 800; $busy = Run 'Prepare' $s } finally { Stop-Process -Id $holder.Id -Force }
        Assert-True ($busy -eq 35) "busy root code: $busy"
        Assert-True ((Get-Key $s) -eq $key -and !(Get-Names $s '.old-*').Count -and $svc.Status -eq 'Running') 'busy root moved or service stopped'
        Write-Output 'PASS working-directory handle blocks the migration with code 35'

        # T-03 the root name is taken between rename and create: squat code, squatter untouched, old tree back.
        $s = New-Station "$work\t03"; $key = Get-Key $s; $bk3 = "$work\bk03"
        $real = ${function:New-ProtectedRoot}
        function New-ProtectedRoot($Root) { New-Item -ItemType Directory -Path $Root | Out-Null; Set-Content -LiteralPath "$Root\squat.txt" -Value 'squatter'; & $real $Root }
        try { $squat = Run 'Prepare' $s $bk3 } finally { ${function:New-ProtectedRoot} = $real }
        $moved = @(Get-Names $s '.new-*')
        Assert-True ($squat -eq 36) "squat code: $squat"
        Assert-True ((Get-Key $s) -eq $key -and $moved.Count -eq 1 -and (Get-Content -LiteralPath "$($moved[0].FullName)\squat.txt") -eq 'squatter' -and $svc.Status -eq 'Running') 'old tree not restored or squatter touched'
        Assert-True (!(Test-Path -LiteralPath "$bk3\intent.txt") -and !(Test-Path -LiteralPath "$bk3\marker.txt")) 'records left after recovery'
        Write-Output 'PASS squatted root name: code 36, squatter intact, old tree restored'

        # B1 the squatter keeps a handle on the recreated name: the undo cannot move it, so the service is disabled and never started;
        # once the handle is gone the next Prepare restores the old tree, re-enables the service and migrates again.
        $s = New-Station "$work\t03b"; $key = Get-Key $s; $bk3 = "$work\bk03b"
        function New-ProtectedRoot($Root) {
            New-Item -ItemType Directory -Path $Root | Out-Null
            $script:holder = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList "/k cd /d `"$Root`"" -WindowStyle Hidden -PassThru
            Start-Sleep -Milliseconds 800; & $real $Root
        }
        try { $held = Run 'Prepare' $s $bk3 } finally { ${function:New-ProtectedRoot} = $real }
        Assert-True ($held -eq 30 -and $svc.Mode -eq 'Disabled' -and $svc.Starts -eq 0 -and (Test-Path -LiteralPath "$bk3\intent.txt")) "held squatter: $held $($svc.Mode) $($svc.Starts)"
        Stop-Process -Id $holder.Id -Force; $holder.WaitForExit()
        Assert-True ((Run 'Prepare' $s $bk3) -eq 11 -and $svc.Mode -eq 'Auto' -and @(Get-Names $s '.new-*').Count -eq 1) 'recovery after the handle is gone'
        Write-Output 'PASS squatter handle: service disabled and never started, recovered and re-enabled afterwards'

        # T-09 a crash after the rename, and after the create, is recovered from the intent record by Rollback and by the next Prepare.
        $bk9 = "$work\bk09"; Open-BackupDir $bk9
        foreach ($crash in 'rename', 'create') {
            $s = New-Station "$work\t09$crash"; $key = Get-Key $s; $guid = [guid]::NewGuid().ToString('N')
            Write-Intent $bk9 $s $guid $key 'pending'
            $handle = Open-PinnedDirectory $s
            try { Assert-True ((Move-Pinned $handle "$s.old-$guid") -eq 0) 'setup rename' } finally { $handle.Dispose() }
            if ($crash -eq 'create') { New-ProtectedRoot $s; New-ProtectedTree $s $me; Write-RootMarker $s $bk9 }
            Assert-True ((Run 'Rollback' $s $bk9) -eq 0 -and (Get-Key $s) -eq $key -and $svc.Status -eq 'Running') "rollback after $crash"
            Assert-True (!(Test-Path -LiteralPath "$bk9\intent.txt") -and !(Test-Path -LiteralPath "$bk9\marker.txt")) "records left after $crash"
            # The same crash state, recovered by the next Prepare, which then migrates again.
            Write-Intent $bk9 $s $guid $key 'pending'
            $handle = Open-PinnedDirectory $s; try { Move-Pinned $handle "$s.old-$guid" | Out-Null } finally { $handle.Dispose() }
            Assert-True ((Run 'Prepare' $s $bk9) -eq 11 -and (Get-Key $s) -ne $key -and (Test-Path -LiteralPath "$s\app\config.json")) "prepare after $crash"
        }
        Write-Output 'PASS crash after rename and after create recovered by Rollback and by Prepare'

        # T-12 an existing root or backup folder is never adopted by a strict create; an unsafe backup folder is not touched.
        $e = New-Item -ItemType Directory -Path "$work\t12"; $before = Get-Descriptor $e.FullName
        Assert-True ((Throws { New-ProtectedRoot $e.FullName }) -and (Throws { New-ProtectedDirectory $e.FullName $BackupSddl }) -and $before -eq (Get-Descriptor $e.FullName)) 'strict create adopted an existing folder'
        $unsafe = New-Item -ItemType Directory -Path "$work\bk-unsafe"; Add-Rule $unsafe.FullName 'S-1-5-11' 'Modify'; $before = Get-Descriptor $unsafe.FullName
        Expect-Code 20 { Open-BackupDir $unsafe.FullName }
        Assert-True ($before -eq (Get-Descriptor $unsafe.FullName)) 'unsafe backup folder was modified'
        # Fresh install over an existing empty folder: deleted non-recursively by handle and created again; a non-empty one fails.
        $s = "$work\t12e"; New-Item -ItemType Directory -Path $s | Out-Null; $key = Get-Key $s; Use-Station $s 1060
        Assert-True ((Run 'Prepare' $s "$work\bk12") -eq 10 -and (Get-Key $s) -ne $key -and (Test-MarkerMatch $s "$work\bk12")) 'empty folder not recreated strictly'
        Assert-SafeTree $s ''
        Set-Content -LiteralPath "$s\keep.txt" -Value 'x'; Use-Station $s 1060; Expect-Code 28 { Invoke-Lifecycle 'Prepare' "$s" "$work\bk12" }
        Assert-True (Test-Path -LiteralPath "$s\keep.txt") 'non-empty folder touched'
        Write-Output 'PASS strict create never adopts; empty folder recreated, non-empty refused'
    }

    # Binary backup and rollback: everything the installer replaces comes back, stale files vanish.
    function Set-Parts($Text) {
        foreach ($part in $InstallParts) {
            if ($part -like 'app\*') { New-Item -ItemType Directory -Path "$app\$part" -Force | Out-Null; Set-Content -LiteralPath "$app\$part\a.js" -Value $Text }
            else { Set-Content -LiteralPath "$app\$part" -Value $Text }
        }
    }
    # A backup is built in files.new and becomes files only through Publish-InstallBackup.
    function Save-Backup($Dir) { Backup-InstallFiles $app $Dir; Publish-InstallBackup $Dir }
    Set-Parts 'old'
    Save-Backup "$work\files-backup"
    Assert-True (Test-Path -LiteralPath "$work\files-backup\files\READY") 'binary backup not marked ready'
    Set-Parts 'new'
    Set-Content -LiteralPath "$app\app\src\stale.js" -Value 'x'
    Restore-InstallFiles $app "$work\files-backup"
    foreach ($part in $InstallParts) {
        $file = if ($part -like 'app\*') { "$app\$part\a.js" } else { "$app\$part" }
        Assert-True ((Get-Content -LiteralPath $file -Raw).Trim() -eq 'old') "not restored: $part"
    }
    Assert-True (!(Test-Path -LiteralPath "$app\app\src\stale.js")) 'stale file survived the restore'
    Write-Output 'PASS binary backup and restore round trip'

    # Baseline layout: the 45d5700 installer never shipped the helper. Backup must still succeed.
    Set-Parts 'old'
    Remove-Item -LiteralPath "$app\service-lifecycle.ps1" -Force
    Save-Backup "$work\files-baseline"
    $manifest = @(Get-Content -LiteralPath "$work\files-baseline\files\READY")
    Assert-True ($manifest -notcontains 'service-lifecycle.ps1' -and $manifest -contains 'app\src' -and $manifest.Count -eq $InstallParts.Count - 1) "unexpected manifest: $manifest"
    Set-Parts 'new'    # the upgrade adds the helper
    Restore-InstallFiles $app "$work\files-baseline"
    Assert-True (!(Test-Path -LiteralPath "$app\service-lifecycle.ps1")) 'helper absent expected after restore'
    foreach ($part in $InstallParts | Where-Object { $_ -ne 'service-lifecycle.ps1' }) {
        $file = if ($part -like 'app\*') { "$app\$part\a.js" } else { "$app\$part" }
        Assert-True ((Get-Content -LiteralPath $file -Raw).Trim() -eq 'old') "baseline part not restored: $part"
    }
    # A required part missing fails closed and the existing READY backup is left exactly as it was.
    Remove-Item -LiteralPath "$app\app\node_modules" -Recurse -Force
    $threw = $false
    try { Backup-InstallFiles $app "$work\files-baseline" } catch { $threw = $true }
    Assert-True $threw 'required part missing must fail closed'
    Assert-True ((@(Get-Content -LiteralPath "$work\files-baseline\files\READY") -join ',') -eq ($manifest -join ',')) 'existing READY backup changed by a broken source'
    Assert-True ((Get-Content -LiteralPath "$work\files-baseline\files\app\node_modules\a.js" -Raw).Trim() -eq 'old') 'existing backup content lost'
    Assert-True (!(Test-Path -LiteralPath "$work\files-baseline\files.new")) 'broken source left a staging folder'
    Write-Output 'PASS baseline-layout backup and restore (helper optional, required parts enforced, last good backup kept)'

    # Generations: the new copy replaces the old only after the swap; an interrupted swap is recovered.
    Set-Parts 'v1'; Save-Backup "$work\gen"
    Set-Parts 'v2'; Save-Backup "$work\gen"
    Assert-True ((Get-Content -LiteralPath "$work\gen\files\app\src\a.js" -Raw).Trim() -eq 'v2') 'new generation not published'
    Assert-True (!(Test-Path -LiteralPath "$work\gen\files.old") -and !(Test-Path -LiteralPath "$work\gen\files.new")) 'generation leftovers'
    Rename-Item -LiteralPath "$work\gen\files" -NewName 'files.old'    # crash between the two renames
    Remove-Item -LiteralPath "$app\app\src" -Recurse -Force
    $threw = $false
    try { Backup-InstallFiles $app "$work\gen" } catch { $threw = $true }
    Assert-True ($threw -and (Test-Path -LiteralPath "$work\gen\files\READY") -and !(Test-Path -LiteralPath "$work\gen\files.old")) 'interrupted swap not recovered'
    Write-Output 'PASS backup generations swap by rename and recover from an interrupted swap'

    # T8b: the agent folder: strict protected create, idempotent, accepted by profile-store, an existing one never changed.
    if ($elevated) {
        Assert-True ($AgentDir -eq "$work\TrazamarAgent") 'agent folder outside the work folder'
        if (Test-Path -LiteralPath $AgentDir) { Remove-Item -LiteralPath $AgentDir -Recurse -Force }    # a phase above may have created it
        $script:agentLog = @()
        function Write-LifecycleLog($Message) { $script:agentLog += $Message }
        Initialize-AgentRoot
        $entry = Read-AgentRoot
        Assert-True (Test-AgentRoot $entry) 'created agent folder refused'
        Assert-True ($entry.Owner -eq 'S-1-5-32-544' -and $entry.Protected -and
            !@($entry.Rules | Where-Object { $_.IdentityReference.Value -notin 'S-1-5-18', 'S-1-5-32-544' }).Count) 'agent folder owner or DACL'
        $before = Get-Descriptor $AgentDir
        Initialize-AgentRoot
        Assert-True ((Get-Descriptor $AgentDir) -eq $before -and !$agentLog.Count) "second run changed the agent folder: $agentLog"
        # The check the agent itself runs (profile-store Assert-Private) for the LocalSystem service.
        $store = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\src\agent\profile-store.ps1"
        . ([scriptblock]::Create([regex]::Match($store, '(?ms)^function Assert-Private\(\$item\) \{.*?^\}').Value))
        $sid = 'S-1-5-18'
        Assert-Private (Get-Item -LiteralPath $AgentDir -Force)
        # Link helper delivery: what profile-store's take reads ({ origin, code } as text), with a descriptor it accepts.
        Assert-True (!(Test-LinkPending 'production')) 'pending before delivery'
        Publish-LinkCode 'production' 'https://staging.example.com' '01234567' ('d' * 32)
        $inbox = Get-Item -LiteralPath "$AgentDir\production.inbox" -Force
        Assert-Private $inbox
        $acl = $inbox.GetAccessControl()
        Assert-True ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544' -and $acl.AreAccessRulesProtected) 'inbox owner or protection'
        $data = [IO.File]::ReadAllText($inbox.FullName) | ConvertFrom-Json
        Assert-True ($data.origin -ceq 'https://staging.example.com' -and $data.code -is [string] -and $data.code -ceq '01234567' -and $data.delivery -ceq ('d' * 32)) "inbox content $($data | ConvertTo-Json -Compress)"
        Assert-True (Test-LinkPending 'production') 'pending not detected'
        $threw = $false
        try { Publish-LinkCode 'production' 'https://staging.example.com' '76543210' ('e' * 32) } catch { $threw = $true }
        Assert-True ($threw -and ([IO.File]::ReadAllText($inbox.FullName) | ConvertFrom-Json).code -ceq '01234567') 'pending delivery overwritten'
        Assert-True (!@(Get-ChildItem -LiteralPath $AgentDir -Filter '*.tmp' -Force).Count) 'temporary file left behind'
        Remove-Item -LiteralPath $inbox.FullName -Force
        # F6b: the agent's result as the Link phase reads it; absent (or unreadable) is $null; a stored profile is detected.
        Assert-True ($null -eq (Read-LinkResult 'production') -and !(Test-LinkSession 'production')) 'result or session before any'
        [IO.File]::WriteAllText("$AgentDir\production.link-result", '{"profile":"production","status":"alreadyLinked","reason":"register","at":"2026-12-19T00:00:00.000Z","delivery":"' + ('d' * 32) + '"}')
        $result = Read-LinkResult 'production'
        Assert-True ($result.status -ceq 'alreadyLinked' -and $result.delivery -ceq ('d' * 32)) "result read $($result | ConvertTo-Json -Compress)"
        [IO.File]::WriteAllText("$AgentDir\production.link-result", '{"status":')
        Assert-True ($null -eq (Read-LinkResult 'production')) 'malformed result not null'
        [IO.File]::WriteAllText("$AgentDir\production.dpapi", 'x')
        Assert-True (Test-LinkSession 'production') 'stored session not detected'
        foreach ($name in 'production.link-result', 'production.dpapi') { Remove-Item -LiteralPath "$AgentDir\$name" -Force }
        # F6b: profile-store's own 'result' and 'archive' branches (real Save-File / Find-File) in this protected folder.
        foreach ($function in 'Find-File', 'Save-File', 'ConvertTo-StoreJson') {
            . ([scriptblock]::Create([regex]::Match($store, "(?ms)^function $function\(.*?^\}").Value))
        }
        $branch = { param($op) [regex]::Match($store, "(?ms)^    if \(\`$request\.operation -eq '$op'\) \{.*?^    \}").Value }
        $root = $AgentDir; $name = 'production'
        foreach ($status in 'rejected', 'linked') {
            $request = [pscustomobject]@{ operation = 'result'; env = $name; value = [pscustomobject]@{ profile = $name; status = $status; reason = 'code'; at = '2026-12-19T00:00:00.000Z'; delivery = ('d' * 32) } }
            . ([scriptblock]::Create((& $branch 'result')))
            $result = Read-LinkResult $name
            Assert-True ($result.status -ceq $status -and $result.delivery -ceq ('d' * 32)) "store result $status"
        }
        Assert-Private (Get-Item -LiteralPath "$AgentDir\production.link-result" -Force)
        $file = "$AgentDir\production.dpapi"; [IO.File]::WriteAllText($file, 'sealed'); $existing = Find-File $file
        $request = [pscustomobject]@{ operation = 'archive'; env = $name }
        . ([scriptblock]::Create((& $branch 'archive')))
        $archived = @(Get-ChildItem -LiteralPath $AgentDir -Filter 'production.dpapi.archived-*' -Force)
        Assert-True (!(Test-Path -LiteralPath $file) -and $archived.Count -eq 1 -and $archived[0].Name -cmatch '^production\.dpapi\.archived-\d{8}T\d{9}Z$' -and
            [IO.File]::ReadAllText($archived[0].FullName) -ceq 'sealed') "archive $($archived.Name)"
        foreach ($item in @($archived) + @(Get-Item -LiteralPath "$AgentDir\production.link-result" -Force)) { Remove-Item -LiteralPath $item.FullName -Force }
        Write-Output 'PASS link delivery: atomic, never over a pending one, owner Administrators and accepted by profile-store'
        Remove-Item -LiteralPath $AgentDir -Force
        New-Item -ItemType Directory -Path $AgentDir | Out-Null    # someone else's folder: inherited, user-owned
        $before = Get-Descriptor $AgentDir
        Initialize-AgentRoot
        Assert-True ((Get-Descriptor $AgentDir) -eq $before) 'existing agent folder changed'
        Assert-True ($agentLog -contains 'AGENT folder TrazamarAgent not safe, left untouched') "unsafe agent folder not logged: $agentLog"
        Write-Output 'PASS agent folder: protected strict create, idempotent, accepted by profile-store, existing folder never changed'
    } else { Write-Output 'SKIP agent folder (needs elevation)' }
}
finally {
    foreach ($link in @(Read-LinkedPaths $work | Where-Object { $_.StartsWith($work) -and $_ -ne $work })) {
        try { Remove-Link $link } catch { Write-Warning "Could not remove link $link" }
    }
    try {
        & "$env:SystemRoot\System32\icacls.exe" $work /grant "*${me}:(OI)(CI)F" /T /C /L /Q | Out-Null
        Remove-Item -LiteralPath $work -Recurse -Force
    } catch { Write-Warning "Scratch folder left behind: $work" }
}
Write-Output 'Real ACL checks passed'
