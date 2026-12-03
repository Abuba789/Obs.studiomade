param(
    [int]$Port = 4455,
    [switch]$TestRecording,
    [switch]$TestStreaming
)

$ErrorActionPreference = 'Stop'
$base = "http://127.0.0.1:$Port"
$uri = [Uri]"ws://127.0.0.1:$Port/web/control"
$password = $env:OBS_WEB_SMOKE_PASSWORD
if (!$password) {
    $credential = Get-Credential -UserName OBS -Message 'Enter the test OBS WebSocket password'
    $password = $credential.GetNetworkCredential().Password
}

function Assert($Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}

function Invoke-WithTimeout([scriptblock]$Action) {
    $cancel = New-Object System.Threading.CancellationTokenSource 12000
    try { & $Action $cancel.Token } finally { $cancel.Dispose() }
}

function Open-WebSocket([string]$Origin, [Uri]$Endpoint = $uri) {
    $client = New-Object System.Net.WebSockets.ClientWebSocket
    $client.Options.AddSubProtocol('obswebsocket.json')
    if ($Origin) { $client.Options.SetRequestHeader('Origin', $Origin) }
    try {
        $null = Invoke-WithTimeout { param($token) $client.ConnectAsync($Endpoint, $token).GetAwaiter().GetResult() }
        return $client
    } catch {
        $client.Dispose()
        throw
    }
}

function Read-Message($Client) {
    $buffer = New-Object byte[] 16384
    $segment = [ArraySegment[byte]]::new($buffer)
    $body = New-Object System.IO.MemoryStream
    try {
        do {
            $part = Invoke-WithTimeout { param($token) $Client.ReceiveAsync($segment, $token).GetAwaiter().GetResult() }
            if ($part.MessageType -eq 'Close') { return @{ closed = [int]$part.CloseStatus } }
            $body.Write($buffer, 0, $part.Count)
        } while (!$part.EndOfMessage)
        return [Text.Encoding]::UTF8.GetString($body.ToArray()) | ConvertFrom-Json
    } finally {
        $body.Dispose()
    }
}

function Send-Message($Client, $Message) {
    $body = [Text.Encoding]::UTF8.GetBytes(($Message | ConvertTo-Json -Depth 12 -Compress))
    $segment = [ArraySegment[byte]]::new($body)
    $null = Invoke-WithTimeout {
        param($token)
        $Client.SendAsync($segment, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $token).GetAwaiter().GetResult()
    }
}

function Get-Digest([string]$Text) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        return [Convert]::ToBase64String($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)))
    } finally { $hash.Dispose() }
}

function Identify($Client, [string]$Secret) {
    $hello = Read-Message $Client
    Assert ($hello.op -eq 0 -and $hello.d.authentication.challenge) 'Expected an authenticated Hello.'
    $auth = $hello.d.authentication
    $proof = Get-Digest ((Get-Digest ($Secret + $auth.salt)) + $auth.challenge)
    Send-Message $Client @{op = 1; d = @{rpcVersion = 1; authentication = $proof; eventSubscriptions = 206}}
    return Read-Message $Client
}

$events = New-Object System.Collections.Generic.List[object]
function Invoke-Rpc([string]$Type, $Data = @{}, [switch]$ExpectFailure) {
    $id = [Guid]::NewGuid().ToString()
    Send-Message $session @{op = 6; d = @{requestType = $Type; requestId = $id; requestData = $Data}}
    for ($i = 0; $i -lt 200; $i++) {
        $result = Read-Message $session
        if ($result.op -eq 5) { $events.Add($result.d) }
        if ($result.op -eq 7 -and $result.d.requestId -eq $id) {
            Assert ($result.d.requestStatus.result -ne $ExpectFailure.IsPresent) "$Type returned $($result.d.requestStatus.code) $($result.d.requestStatus.comment)"
            return $result.d.responseData
        }
    }
    throw "No response to $Type"
}

function Wait-ObsEvent([scriptblock]$MatchesEvent) {
    if ($events | Where-Object $MatchesEvent | Select-Object -First 1) { return }
    for ($i = 0; $i -lt 200; $i++) {
        $message = Read-Message $session
        if ($message.closed) { throw 'Web session closed while waiting for an event.' }
        if ($message.op -ne 5) { continue }
        $events.Add($message.d)
        if (@($message.d | Where-Object $MatchesEvent).Count) { return }
    }
    throw 'Expected OBS event was not received.'
}

$page = Invoke-WebRequest "$base/" -UseBasicParsing
Assert ($page.StatusCode -eq 200 -and $page.Content -match 'OBS Studio Web') 'Panel HTML unavailable.'
Assert ($page.Headers['Content-Security-Policy'] -match "frame-ancestors 'none'") 'Missing CSP.'
foreach ($asset in @('style.css', 'control.js')) {
    Assert ((Invoke-WebRequest "$base/$asset" -UseBasicParsing).RawContentLength -gt 0) "Missing $asset"
}
foreach ($origin in @('', 'http://example.invalid')) {
    $rejected = $false
    try { $unexpected = Open-WebSocket $origin } catch { $rejected = $true }
    if (!$rejected) { $unexpected.Dispose(); throw 'Upgrade accepted an unauthorized origin.' }
}
$invalid = Open-WebSocket $base
try {
    Assert ((Identify $invalid ([Guid]::NewGuid().ToString())).closed -eq 4009) 'Wrong password was not rejected.'
} finally { $invalid.Dispose() }
Write-Output 'PASS HTTP resources, Origin and password authentication'

$session = Open-WebSocket $base
$testScene = $null
$duplicate = $null
$startingScene = $null
try {
    Assert ((Identify $session $password).op -eq 2) 'Valid password was rejected.'
    $null = Invoke-Rpc GetStreamServiceSettings -ExpectFailure
    $null = Invoke-Rpc GetInputSettings -ExpectFailure
    $null = Invoke-Rpc GetWebProgramFrame @{width = 100000} -ExpectFailure
    $startingScene = (Invoke-Rpc GetSceneList).currentProgramSceneUuid
    $name = 'Web smoke ' + [Guid]::NewGuid().ToString('N').Substring(0,8)
    $testScene = (Invoke-Rpc CreateScene @{sceneName = $name}).sceneUuid
    $null = Invoke-Rpc SetSceneName @{sceneUuid = $testScene; newSceneName = "$name renamed"}
    $duplicate = (Invoke-Rpc DuplicateWebScene @{sceneUuid = $testScene; newSceneName = "$name copy"}).sceneUuid
    $sceneList = (Invoke-Rpc GetSceneList).scenes
    $previous = ($sceneList | Where-Object sceneUuid -eq $duplicate).sceneIndex
    Assert ($null -ne $previous) 'Duplicate scene was absent.'
    $offset = if ($previous -eq 0) { -1 } else { 1 }
    $null = Invoke-Rpc MoveWebScene @{sceneUuid = $duplicate; offset = $offset}
    $after = ((Invoke-Rpc GetSceneList).scenes | Where-Object sceneUuid -eq $duplicate).sceneIndex
    Assert ($after -eq ($previous - $offset)) 'Native scene order did not update.'
    $null = Invoke-Rpc SetCurrentProgramScene @{sceneUuid = $testScene}
    Assert ((Invoke-Rpc GetSceneList).currentProgramSceneUuid -eq $testScene) 'Scene switch was not synchronized.'
    $nativeSession = Open-WebSocket '' ([Uri]"ws://127.0.0.1:$Port/")
    try {
        Assert ((Identify $nativeSession $password).op -eq 2) 'Native RPC authentication failed.'
        & {
            $session = $nativeSession
            $events = New-Object System.Collections.Generic.List[object]
            $null = Invoke-Rpc SetCurrentProgramScene @{sceneUuid = $duplicate}
        }
        Assert ((Invoke-Rpc GetSceneList).currentProgramSceneUuid -eq $duplicate) 'Native scene change was not visible to the web session.'
        Wait-ObsEvent { $_.eventType -eq 'CurrentProgramSceneChanged' -and $_.eventData.sceneUuid -eq $duplicate }
        $null = Invoke-Rpc SetCurrentProgramScene @{sceneUuid = $testScene}
    } finally {
        $nativeSession.Dispose()
    }
    Write-Output 'PASS scene creation, rename, duplication, order and selection'

    $null = Invoke-Rpc CreateInput @{sceneUuid = $testScene; inputKind = 'browser_source'; inputName = "$name denied"} -ExpectFailure
    $null = Invoke-Rpc CreateInput @{
        sceneUuid = $testScene; inputKind = 'ffmpeg_source'; inputName = "$name denied media"
        inputSettings = @{is_local_file = $true; local_file = 'https://example.invalid/video.mp4'}
    } -ExpectFailure
    $kinds = (Invoke-Rpc GetInputKindList).inputKinds
    $textKind = $kinds | Where-Object { $_ -match '^text_gdiplus(_v[0-9]+)?$' } | Sort-Object | Select-Object -Last 1
    Assert ($textKind) 'Windows text source missing.'
    $text = Invoke-Rpc CreateInput @{
        sceneUuid = $testScene; inputKind = $textKind; inputName = "$name text"; inputSettings = @{text = 'OBS Web smoke'}
    }
    $item = @{sceneUuid = $testScene; sceneItemId = $text.sceneItemId}
    $secondText = Invoke-Rpc CreateInput @{
        sceneUuid = $testScene; inputKind = $textKind; inputName = "$name second text"
        inputSettings = @{text = 'Second source'}; sceneItemEnabled = $false
    }
    $null = Invoke-Rpc SetSceneItemIndex ($item + @{sceneItemIndex = 1})
    $null = Invoke-Rpc SetInputName @{inputUuid = $text.inputUuid; newInputName = "$name renamed text"}
    $null = Invoke-Rpc SetSceneItemTransform ($item + @{sceneItemTransform = @{positionX = 72; rotation = 10; scaleX = 1.5}})
    $null = Invoke-Rpc SetSceneItemEnabled ($item + @{sceneItemEnabled = $false})
    $null = Invoke-Rpc SetSceneItemLocked ($item + @{sceneItemLocked = $true})
    $changed = (Invoke-Rpc GetSceneItemList @{sceneUuid = $testScene}).sceneItems | Where-Object sceneItemId -eq $text.sceneItemId
    Assert (!$changed.sceneItemEnabled -and $changed.sceneItemTransform.positionX -eq 72) 'Source state was not applied.'
    Assert ($changed.sceneItemLocked) 'Source lock was not applied.'
    Wait-ObsEvent { $_.eventType -eq 'SceneItemLockStateChanged' -and $_.eventData.sceneItemLocked -and $_.eventData.sceneItemId -eq $text.sceneItemId }
    $null = Invoke-Rpc SetSceneItemLocked ($item + @{sceneItemLocked = $false})
    Assert ($changed.sceneItemIndex -eq 1 -and $changed.sourceName -eq "$name renamed text") 'Source order or rename was not applied.'
    Assert ($changed.sceneItemTransform.rotation -eq 10 -and $changed.sceneItemTransform.scaleX -eq 1.5) 'Source rotation or scale was not applied.'
    $frame = Invoke-Rpc GetWebProgramFrame @{width = 480}
    Assert ($frame.imageData.StartsWith('data:image/jpeg;base64,/9j/')) 'Program preview did not return a JPEG.'
    $null = Invoke-Rpc SetSceneItemEnabled ($item + @{sceneItemEnabled = $true})
    Start-Sleep -Milliseconds 400
    $visibleFrame = Invoke-Rpc GetWebProgramFrame @{width = 480}
    Assert ($frame.imageData -ne $visibleFrame.imageData) 'Program preview did not reflect source visibility.'
    Wait-ObsEvent { $_.eventType -eq 'InputCreated' -and $_.eventData.inputUuid -eq $text.inputUuid }
    foreach ($entry in $events) {
        if ($entry.eventType -eq 'InputCreated') {
            Assert (!$entry.eventData.PSObject.Properties['inputSettings']) 'Source settings leaked into event.'
        }
    }
    $null = Invoke-Rpc RemoveSceneItem $item
    $null = Invoke-Rpc RemoveSceneItem @{sceneUuid = $testScene; sceneItemId = $secondText.sceneItemId}
    Write-Output 'PASS source permissions, source transform, visibility, sanitized events and program preview'

    $audioDevices = Invoke-Rpc GetWebSourceDevices @{inputKind = 'wasapi_input_capture'}
    Assert ($audioDevices.property -eq 'device_id') 'Audio capture properties were unavailable.'
    $audio = Invoke-Rpc CreateInput @{
        sceneUuid = $testScene; inputKind = 'wasapi_input_capture'; inputName = "$name audio"; inputSettings = @{device_id = 'default'}
    }
    $input = @{inputUuid = $audio.inputUuid}
    $null = Invoke-Rpc SetInputVolume ($input + @{inputVolumeDb = -12})
    $null = Invoke-Rpc SetInputMute ($input + @{inputMuted = $true})
    $null = Invoke-Rpc SetWebInputGain ($input + @{gainDb = 3})
    Assert ([Math]::Abs((Invoke-Rpc GetInputVolume $input).inputVolumeDb + 12) -lt 0.1) 'Audio fader did not update.'
    Assert ((Invoke-Rpc GetInputMute $input).inputMuted) 'Mute did not update.'
    Assert ((Invoke-Rpc GetWebInputGain $input).gainDb -eq 3) 'Gain filter did not update.'
    Write-Output 'PASS audio fader, mute and native gain filter'

    $null = Invoke-Rpc GetStats
    $stream = Invoke-Rpc GetStreamStatus
    if ($TestStreaming) {
        Assert (!$stream.outputActive) 'A stream is already active.'
        $null = Invoke-Rpc StartStream
        try {
            for ($i = 0; $i -lt 30; $i++) {
                $stream = Invoke-Rpc GetStreamStatus
                if ($stream.outputActive -and $stream.outputBytes -gt 0) { break }
                Start-Sleep -Milliseconds 250
            }
            Assert ($stream.outputActive -and $stream.outputBytes -gt 0) 'Stream sent no bytes.'
        } finally {
            if ((Invoke-Rpc GetStreamStatus).outputActive) { $null = Invoke-Rpc StopStream }
        }
        Write-Output 'PASS stream start, transmitted bytes and stop'
    }
    $record = Invoke-Rpc GetRecordStatus
    if ($TestRecording) {
        Assert (!$record.outputActive) 'A recording is already active.'
        $null = Invoke-Rpc StartRecord
        try {
            Start-Sleep -Milliseconds 1000
            Assert ((Invoke-Rpc GetRecordStatus).outputActive) 'Recording did not start.'
            $null = Invoke-Rpc PauseRecord
            Assert ((Invoke-Rpc GetRecordStatus).outputPaused) 'Recording did not pause.'
            $null = Invoke-Rpc ResumeRecord
            Assert (!(Invoke-Rpc GetRecordStatus).outputPaused) 'Recording did not resume.'
        } finally {
            $stopped = Invoke-Rpc StopRecord
        }
        Assert ($stopped.outputPath -and (Test-Path -LiteralPath $stopped.outputPath)) 'Recording output missing.'
        Write-Output 'PASS start, pause, resume, stop and recording file'
    } else {
        Write-Output 'PASS recording and streaming status. Use -TestRecording for the full recording cycle.'
    }
} finally {
    try {
        if ($startingScene) { $null = Invoke-Rpc SetCurrentProgramScene @{sceneUuid = $startingScene} }
        if ($duplicate) { $null = Invoke-Rpc RemoveScene @{sceneUuid = $duplicate} }
        if ($testScene) { $null = Invoke-Rpc RemoveScene @{sceneUuid = $testScene} }
    } finally {
        $session.Dispose()
    }
}
