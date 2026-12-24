param([switch]$LibraryOnly)

$root = [IO.Path]::GetFullPath($(if ($env:ARCTURA_STUDIO_ROOT) { $env:ARCTURA_STUDIO_ROOT } else { $env:NOVEL_STUDIO_ROOT }))
$serverPath = [IO.Path]::GetFullPath((Join-Path $root 'server.js'))

function Get-NodeStatus {
  $nodePath = $null
  if ($env:ARCTURA_NODE_EXE -and (Test-Path -LiteralPath $env:ARCTURA_NODE_EXE -PathType Leaf)) {
    $nodePath = [IO.Path]::GetFullPath($env:ARCTURA_NODE_EXE)
  } else {
    $bundledNode = Join-Path $root 'runtime\node.exe'
    if (Test-Path -LiteralPath $bundledNode -PathType Leaf) {
      $nodePath = [IO.Path]::GetFullPath($bundledNode)
    } else {
      $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($node) { $nodePath = $node.Source }
    }
  }
  if (-not $nodePath) {
    return [pscustomobject]@{ Ready = $false; Message = '未找到 Node.js，请安装 Node.js 22 或更高版本。'; Path = $null }
  }
  try { $version = (& $nodePath --version 2>$null) } catch {
    return [pscustomobject]@{ Ready = $false; Message = "无法运行 Node.js：$($_.Exception.Message)"; Path = $nodePath }
  }
  if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(\d+)\.') {
    return [pscustomobject]@{ Ready = $false; Message = 'Node.js 版本检测失败。'; Path = $nodePath }
  }
  $major = [int]$Matches[1]
  if ($major -lt 22) {
    return [pscustomobject]@{ Ready = $false; Message = "Node.js $version 版本过低，需要 22 或更高版本。"; Path = $nodePath }
  }
  try { & $nodePath -e "require('node:sqlite')" 2>$null } catch {
    return [pscustomobject]@{ Ready = $false; Message = "Node.js 模块检测失败：$($_.Exception.Message)"; Path = $nodePath }
  }
  if ($LASTEXITCODE -ne 0) {
    return [pscustomobject]@{ Ready = $false; Message = "Node.js $version 无法使用 node:sqlite，请安装支持该模块的较新版本。"; Path = $nodePath }
  }
  $source = if ($nodePath -ieq [IO.Path]::GetFullPath((Join-Path $root 'runtime\node.exe'))) { '内置' } else { '系统' }
  return [pscustomobject]@{ Ready = $true; Message = "$source Node.js $version 可用。"; Path = $nodePath }
}

function Get-ExpressStatus {
  param($Node)
  if (-not $Node.Ready) {
    return [pscustomobject]@{ Ready = $false; Message = '请先修复 Node.js，再检测 Express。' }
  }
  Push-Location $root
  try {
    $version = & $Node.Path -p "require('./node_modules/express/package.json').version" 2>$null
    $code = $LASTEXITCODE
  } catch {
    return [pscustomobject]@{ Ready = $false; Message = "Express 加载检测失败：$($_.Exception.Message)" }
  } finally { Pop-Location }
  if ($code -ne 0) {
    return [pscustomobject]@{ Ready = $false; Message = 'Express 未安装、无法加载或依赖异常；可选择安装项目依赖。' }
  }
  $version = ($version | Out-String).Trim()
  if (-not $version) {
    return [pscustomobject]@{ Ready = $false; Message = 'Express 检测结果无法解析；可选择安装项目依赖。' }
  }
  return [pscustomobject]@{ Ready = $true; Message = "Express $version 符合项目依赖要求。" }
}

function Get-NpmStatus {
  param($Node)

  $runtimeRoot = Join-Path $root 'runtime'
  $bundledCliCandidates = @(
    (Join-Path $runtimeRoot 'node_modules\npm\bin\npm-cli.js'),
    (Join-Path $runtimeRoot 'lib\node_modules\npm\bin\npm-cli.js'),
    (Join-Path $runtimeRoot 'npm-cli.js')
  )
  foreach ($cli in $bundledCliCandidates) {
    if (Test-Path -LiteralPath $cli -PathType Leaf) {
      return [pscustomobject]@{ Ready = $true; Kind = 'node-cli'; Path = [IO.Path]::GetFullPath($cli); Message = '找到内置 npm。' }
    }
  }

  $bundledCmd = Join-Path $runtimeRoot 'npm.cmd'
  if (Test-Path -LiteralPath $bundledCmd -PathType Leaf) {
    return [pscustomobject]@{ Ready = $true; Kind = 'command'; Path = [IO.Path]::GetFullPath($bundledCmd); Message = '找到内置 npm。' }
  }

  $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($npm) {
    return [pscustomobject]@{ Ready = $true; Kind = 'command'; Path = $npm.Source; Message = '找到系统 npm。' }
  }

  return [pscustomobject]@{ Ready = $false; Kind = $null; Path = $null; Message = '未找到 npm。请安装项目内置 npm，或安装 Node.js/npm。' }
}

function Get-OllamaStatus {
  $command = Get-Command ollama.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $base = if ($env:OLLAMA_URL) { $env:OLLAMA_URL } else { 'http://127.0.0.1:11434' }
  try {
    $uri = [Uri]$base
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -notin @('http', 'https') -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) { throw '无效地址' }
  } catch {
    return [pscustomobject]@{ Online = $false; Message = 'OLLAMA_URL 无效：请使用不含凭据、查询参数或片段的 HTTP(S) 地址。' }
  }
  $displayBase = $uri.GetLeftPart([UriPartial]::Path).TrimEnd('/')
  try {
    $url = $displayBase + '/api/tags'
    $data = Invoke-RestMethod -Uri $url -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
    if (-not $data -or -not $data.PSObject.Properties['models'] -or $data.models -isnot [array]) {
      throw '服务未返回有效的模型列表'
    }
    $models = @($data.models)
    if ($models.Count -eq 0) {
      $message = "Ollama 服务在线（$displayBase），但没有可用模型。"
    } else {
      $message = "Ollama 服务在线（$displayBase），发现 $($models.Count) 个模型。"
    }
    if (-not $command) { $message += ' 未在 PATH 找到本机 ollama.exe，服务可能位于远程或程序不在 PATH。' }
    return [pscustomobject]@{ Online = $true; Message = $message }
  } catch {
    if ($command) {
      $message = "找到 Ollama，但无法连接 ${displayBase}：$($_.Exception.Message)。请启动 Ollama。"
    } else {
      $message = "未在 PATH 找到 Ollama，且无法连接 ${displayBase}：$($_.Exception.Message)。请确认是否已安装；安装地址：https://ollama.com/download"
    }
    return [pscustomobject]@{ Online = $false; Message = $message }
  }
}

function Get-ServicePort {
  $text = if ($env:PORT) { $env:PORT } else { '5178' }
  $port = 0
  if (-not [int]::TryParse($text, [ref]$port) -or $port -lt 0 -or $port -gt 65535) {
    throw 'PORT 必须是 0 到 65535 之间的整数。'
  }
  return $port
}

function Get-ServiceStatus {
  param([int]$Port)
  if ($Port -eq 0) {
    return [pscustomobject]@{ State = 'dynamic'; Processes = @(); Message = 'PORT=0 使用动态端口；请在服务启动窗口查看地址并按 Ctrl+C 停止。' }
  }
  try {
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -eq $Port })
    if (-not $listeners.Count) {
      return [pscustomobject]@{ State = 'stopped'; Processes = @(); Message = "端口 $Port 未监听。" }
    }
    $processes = @()
    foreach ($id in @($listeners.OwningProcess | Sort-Object -Unique)) {
      $process = $null
      try { $process = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -ErrorAction Stop } catch { }
      $pattern = '^\s*(?:"[^"]+"|\S+)\s+(?:"' + [regex]::Escape($serverPath) + '"|' + [regex]::Escape($serverPath) + ')(?:\s|$)'
      $owned = $null -ne $process -and $process.Name -ieq 'node.exe' -and
        $process.CommandLine -and $process.CommandLine -match $pattern -and $null -ne $process.CreationDate
      $processes += [pscustomobject]@{
        Id = [int]$id
        Owned = [bool]$owned
        Started = if ($process -and $process.CreationDate) { $process.CreationDate.ToUniversalTime().Ticks } else { $null }
        Name = if ($process) { $process.Name } else { '无法读取进程信息' }
      }
    }
    $ownedCount = @($processes | Where-Object { $_.Owned }).Count
    $message = "端口 $Port 被占用："
    foreach ($process in $processes) {
      $kind = if ($process.Owned) { '本项目服务' } else { '未知或旧版进程，禁止自动停止' }
      $message += " PID $($process.Id)（$($process.Name)，$kind）；"
    }
    $state = if ($ownedCount -eq $processes.Count) { 'running' } else { 'unknown' }
    return [pscustomobject]@{ State = $state; Processes = $processes; Message = $message }
  } catch {
    return [pscustomobject]@{ State = 'error'; Processes = @(); Message = "服务状态检测失败：$($_.Exception.Message)" }
  }
}

function Confirm-Action {
  param([string]$Message)
  $answer = Read-Host "$Message 输入 YES 确认"
  return $null -ne $answer -and $answer.Trim() -ceq 'YES'
}

function Show-Status {
  $node = Get-NodeStatus
  Write-Host "`n[Node.js] $($node.Message)"
  $express = Get-ExpressStatus $node
  Write-Host "[Express] $($express.Message)"
  $ollama = Get-OllamaStatus
  Write-Host "[Ollama] $($ollama.Message)"
  Write-Host '          Ollama 可选：使用远程 Provider 时无需本机 Ollama。'
  try {
    $service = Get-ServiceStatus (Get-ServicePort)
    Write-Host "[服务] $($service.Message)"
  } catch { Write-Host "[服务] 检测失败：$($_.Exception.Message)" }
}

function Install-Node {
  $winget = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $winget) {
    Write-Host '未找到 winget。请从 https://nodejs.org/ 安装 Node.js LTS。'
    return
  }
  if (-not (Confirm-Action '将通过 winget 下载并安装或升级 Node.js LTS，可能需要管理员授权，并将接受软件包及源协议。')) { return }
  try {
    & $winget.Source install --id OpenJS.NodeJS.LTS --exact --source winget --accept-package-agreements --accept-source-agreements
    $code = $LASTEXITCODE
  } catch { Write-Host "无法运行 Node.js 安装命令：$($_.Exception.Message)"; return }
  if ($code -ne 0) {
    Write-Host "Node.js 安装命令失败（退出码 $code）；请查看上方输出或访问 https://nodejs.org/。"
  } else {
    Write-Host '安装命令已完成。请关闭本工具并重新打开，以刷新 PATH，然后重新检测。'
  }
}

function Install-Dependencies {
  $node = Get-NodeStatus
  if (-not $node.Ready) { Write-Host $node.Message; return }
  $npm = Get-NpmStatus $node
  if (-not $npm.Ready) { Write-Host $npm.Message; return }
  if (-not (Confirm-Action '将在项目目录运行 npm install，可能联网、执行依赖脚本并更新锁文件。')) { return }
  Push-Location $root
  try {
    if ($npm.Kind -eq 'node-cli') {
      & $node.Path $npm.Path install
    } else {
      & $npm.Path install
    }
    $code = $LASTEXITCODE
  } catch {
    Write-Host "无法运行依赖安装命令：$($_.Exception.Message)"
    return
  } finally { Pop-Location }
  if ($code -ne 0) { Write-Host "依赖安装失败（退出码 $code），请查看上方输出。"; return }
  $result = Get-ExpressStatus $node
  Write-Host $result.Message
}

function Stop-NovelService {
  param([int]$Port)
  $status = Get-ServiceStatus $Port
  Write-Host $status.Message
  if ($status.State -ne 'running') {
    if ($status.State -eq 'unknown') { Write-Host '无法安全确认全部监听进程属于本项目，不会停止任何进程。请在原服务窗口按 Ctrl+C。' }
    return $false
  }
  if (-not (Confirm-Action '停止服务会中断连接，未保存的编辑可能丢失。请先保存。')) { return $false }
  foreach ($expected in $status.Processes) {
    $current = Get-ServiceStatus $Port
    $same = @($current.Processes | Where-Object { $_.Id -eq $expected.Id -and $_.Owned -and $_.Started -eq $expected.Started })
    if ($current.State -ne 'running' -or $same.Count -ne 1) {
      Write-Host '进程或端口状态已改变，已取消停止；请重新检测。'
      return $false
    }
    try { Stop-Process -Id $expected.Id -ErrorAction Stop } catch {
      Write-Host "停止 PID $($expected.Id) 失败：$($_.Exception.Message)"
      return $false
    }
  }
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt 5) {
    Start-Sleep -Milliseconds 250
    $after = Get-ServiceStatus $Port
    if ($after.State -eq 'stopped') { Write-Host '服务已停止。'; return $true }
    if ($after.State -in @('unknown', 'error')) { Write-Host $after.Message; return $false }
  }
  Write-Host '停止请求已发送，但端口仍被占用；请重新检测。'
  return $false
}

function Start-NovelService {
  param([int]$Port)
  $status = Get-ServiceStatus $Port
  if ($status.State -ne 'stopped') { Write-Host $status.Message; return }
  $node = Get-NodeStatus
  $express = Get-ExpressStatus $node
  if (-not $node.Ready -or -not $express.Ready) {
    Write-Host $node.Message
    Write-Host $express.Message
    return
  }
  $launcher = Join-Path $root 'start.cmd'
  if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { Write-Host '找不到 start.cmd。'; return }
  try {
    Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c ""{0}""' -f $launcher) -WorkingDirectory $root -ErrorAction Stop | Out-Null
  } catch { Write-Host "无法启动服务窗口：$($_.Exception.Message)"; return }
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt 15) {
    Start-Sleep -Milliseconds 250
    $started = Get-ServiceStatus $Port
    if ($started.State -eq 'running') { Write-Host "服务已监听端口 $Port。"; return }
    if ($started.State -in @('unknown', 'error')) { Write-Host $started.Message; return }
  }
  Write-Host '尚未检测到服务启动；请查看新窗口中的错误信息。'
}

function Restart-NovelService {
  param([int]$Port)
  $status = Get-ServiceStatus $Port
  if ($status.State -eq 'stopped') { Start-NovelService $Port; return }
  if ($status.State -ne 'running') { Write-Host $status.Message; return }
  if (Stop-NovelService $Port) { Start-NovelService $Port }
}

function Show-Menu {
  Write-Host 'Arctura Writer 环境检测与服务管理'
  Show-Status
  while ($true) {
    Write-Host "`n1 重新检测  2 安装项目依赖  3 安装或升级 Node.js"
    Write-Host '4 启动服务  5 停止服务  6 重启服务  0 退出'
    $choice = Read-Host '请选择'
    if ($null -eq $choice -or ([Console]::IsInputRedirected -and -not $choice.Trim())) { return }
    switch ($choice.Trim()) {
      '1' { Show-Status }
      '2' { Install-Dependencies }
      '3' { Install-Node }
      '4' { try { Start-NovelService (Get-ServicePort) } catch { Write-Host "启动失败：$($_.Exception.Message)" } }
      '5' { try { [void](Stop-NovelService (Get-ServicePort)) } catch { Write-Host "停止失败：$($_.Exception.Message)" } }
      '6' { try { Restart-NovelService (Get-ServicePort) } catch { Write-Host "重启失败：$($_.Exception.Message)" } }
      '0' { return }
      default { Write-Host '请输入菜单编号。' }
    }
  }
}

if (-not $LibraryOnly) { Show-Menu }
