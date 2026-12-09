# GameTask - ponte com o ActivityWatch
# Le no ActivityWatch deste computador o que foi usado (so o tempo com alguem mexendo) e manda para o GameTask.
# Instalado pelo arquivo GameTask-PC.cmd que o painel dos pais baixa. Roda sozinho a cada 5 minutos.
#   -Instalar -Chave X -Base URL : guarda a chave, cria a tarefa agendada e manda o primeiro envio
#   -Remover                     : tira a tarefa e apaga a pasta
#   (sem parametro)              : um envio (e o que a tarefa agendada roda)
param([switch]$Instalar, [switch]$Remover, [string]$Chave, [string]$Base)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Pasta = Join-Path $env:LOCALAPPDATA 'GameTask'
$Estado = Join-Path $Pasta 'estado.json'
$Tarefa = 'GameTask - tempo no computador'
$AW = 'http://localhost:5600/api/0'

function Ler-Estado { if (Test-Path $Estado) { Get-Content $Estado -Raw -Encoding UTF8 | ConvertFrom-Json } }
function Gravar-Estado($s) { New-Item -ItemType Directory -Force $Pasta | Out-Null; $s | ConvertTo-Json | Set-Content $Estado -Encoding UTF8 }

function Enviar {
  $s = Ler-Estado
  if (-not $s) { throw 'Computador ainda nao ligado. Baixe o arquivo de novo no painel dos pais do GameTask.' }
  $ini = [DateTimeOffset]::Parse($s.desde).UtcDateTime
  $fim = [DateTime]::UtcNow
  $q = @{
    timeperiods = @($ini.ToString('o') + '/' + $fim.ToString('o'))
    query = @(
      'afk = flood(query_bucket(find_bucket("aw-watcher-afk_")));',
      'not_afk = filter_keyvals(afk, "status", ["not-afk"]);',
      'win = flood(query_bucket(find_bucket("aw-watcher-window_")));',
      'win = filter_period_intersect(win, not_afk);',
      'RETURN = sort_by_timestamp(win);'
    )
  } | ConvertTo-Json -Depth 5
  $r = Invoke-RestMethod -Method Post -Uri "$AW/query/" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($q)) -TimeoutSec 30
  $eventos = @($r)
  if ($eventos.Count -eq 1 -and $eventos[0] -is [Array]) { $eventos = @($eventos[0]) } # [[...]] -> [...]

  # junta trechos seguidos do mesmo programa e titulo (pausas menores que 1 minuto)
  $trechos = New-Object System.Collections.ArrayList
  $cur = $null
  foreach ($e in $eventos) {
    if (-not $e.data) { continue }
    $t = [DateTimeOffset]::Parse([string]$e.timestamp).UtcDateTime
    $d = [double]$e.duration
    $app = [string]$e.data.app; $tit = [string]$e.data.title
    if ($cur -and $cur.app -eq $app -and $cur.title -eq $tit -and ($t - $cur.fim).TotalSeconds -lt 60) {
      $cur.secs += $d; $cur.fim = $t.AddSeconds($d); continue
    }
    $cur = @{ app = $app; title = $tit; ini = $t; fim = $t.AddSeconds($d); secs = $d }
    [void]$trechos.Add($cur)
  }
  $envio = @($trechos | Where-Object { $_.secs -ge 10 } | ForEach-Object {
    $ti = $_.title; if ($ti.Length -gt 200) { $ti = $ti.Substring(0, 200) }
    @{ start = $_.ini.ToString('o'); secs = [int][Math]::Round($_.secs); app = $_.app; title = $ti }
  })

  # manda em partes de 150 (o ultimo trecho vai de novo na proxima vez, com a duracao atualizada)
  $h = @{ Authorization = "Bearer $($s.chave)" }
  $i = 0
  do {
    $parte = @($envio | Select-Object -Skip $i -First 150)
    $corpo = @{ events = $parte } | ConvertTo-Json -Depth 4 -Compress
    if ($parte.Count -eq 0) { $corpo = '{"events":[]}' }
    elseif ($parte.Count -eq 1) { $corpo = '{"events":[' + (ConvertTo-Json $parte[0] -Compress) + ']}' } # PowerShell 5 vira objeto, nao lista
    Invoke-RestMethod -Method Post -Uri "$($s.base)/api/pc/usage" -Headers $h -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($corpo)) -TimeoutSec 30 | Out-Null
    $i += 150
  } while ($i -lt $envio.Count)

  if ($trechos.Count) { $s.desde = $trechos[$trechos.Count - 1].ini.ToString('o') }
  else { $s.desde = $fim.AddMinutes(-2).ToString('o') }
  Gravar-Estado $s
  return $envio.Count
}

if ($Remover) {
  Unregister-ScheduledTask -TaskName $Tarefa -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item $Pasta -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host 'GameTask desligado deste computador.'
  return
}

if ($Instalar) {
  if (-not $Chave -or -not $Base) { Write-Host 'Faltou a chave. Baixe o arquivo de novo no painel dos pais do GameTask.' -ForegroundColor Red; return }
  # comeca do inicio de hoje: o painel ja mostra o que foi usado hoje
  Gravar-Estado ([pscustomobject]@{ chave = $Chave; base = $Base.TrimEnd('/'); desde = ([DateTimeOffset](Get-Date).Date).ToString('o') })

  # roda escondido (sem piscar janela) a cada 5 minutos, nesta conta do Windows, sem precisar de administrador
  $vbs = Join-Path $Pasta 'rodar.vbs'
  $ps1 = Join-Path $Pasta 'ponte.ps1'
  Set-Content $vbs -Encoding ASCII -Value ('CreateObject("WScript.Shell").Run "powershell -NoProfile -ExecutionPolicy Bypass -File ""' + $ps1 + '""", 0, False')
  $acao = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '"')
  $quando = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $ajustes = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $Tarefa -Action $acao -Trigger $quando -Settings $ajustes -Description 'Manda para o GameTask o tempo usado neste computador (ActivityWatch).' -Force | Out-Null

  try { Invoke-RestMethod "$AW/info" -TimeoutSec 5 | Out-Null } catch {
    Write-Host ''
    Write-Host 'O ActivityWatch nao esta aberto neste computador.' -ForegroundColor Yellow
    Write-Host 'Abra o ActivityWatch (e deixe ele abrir junto com o Windows). O GameTask comeca a receber sozinho.'
    Write-Host ''
    return
  }
  try { $n = Enviar } catch { Write-Host ('Nao consegui enviar agora: ' + $_.Exception.Message) -ForegroundColor Yellow; return }
  Write-Host ''
  Write-Host 'Pronto! Este computador esta ligado ao GameTask.' -ForegroundColor Green
  Write-Host 'Pode fechar esta janela. A cada 5 minutos o tempo usado aparece no painel dos pais.'
  Write-Host ''
  return
}

# envio da tarefa agendada: sem ActivityWatch aberto, nao faz nada
try { Invoke-RestMethod "$AW/info" -TimeoutSec 5 | Out-Null } catch { return }
Enviar | Out-Null
