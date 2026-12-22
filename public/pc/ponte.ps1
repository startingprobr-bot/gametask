# GameTask - ponte com o ActivityWatch
# Pergunta quem vai usar o computador e manda para o GameTask o que cada filho usou (lido no ActivityWatch,
# so o tempo com alguem mexendo). O tempo do responsavel (entra com o PIN dos pais) nao e enviado.
# Instalado pelo arquivo GameTask-PC.cmd que o painel dos pais baixa.
#   -Instalar -Chave X -Base URL : guarda a chave, cria a tarefa agendada e liga
#   -Remover                     : para, tira a tarefa e apaga a pasta
#   (sem parametro)              : fica rodando (a tarefa agendada chama a cada 5 min; se ja esta rodando, sai)
param([switch]$Instalar, [switch]$Remover, [string]$Chave, [string]$Base)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Pasta = Join-Path $env:LOCALAPPDATA 'GameTask'
$Estado = Join-Path $Pasta 'estado.json'
$Tarefa = 'GameTask - tempo no computador'
$AW = 'http://localhost:5600/api/0'
# nomes diferentes de $parado: no PowerShell $Parado e $parado sao a mesma variavel
$OcioFilho = 600   # 10 min sem mexer (nem som tocando): quem chegar depois precisa dizer quem e
$OcioPais = 180    # responsavel: 3 min

function Ler-Estado { if (Test-Path $Estado) { Get-Content $Estado -Raw -Encoding UTF8 | ConvertFrom-Json } }
function Gravar-Estado($s) { New-Item -ItemType Directory -Force $Pasta | Out-Null; ConvertTo-Json -InputObject $s -Depth 4 | Set-Content $Estado -Encoding UTF8 }
function Em-Utc($x) { if ($x -is [DateTime]) { return $x.ToUniversalTime() }; [DateTimeOffset]::Parse([string]$x, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime } # PowerShell 7 ja entrega data

# Quem esta usando, a partir de que hora: kid > 0 = filho, 0 = responsavel, -1 = ninguem disse (nao envia)
function Marcar([int]$kid, [DateTime]$quando) {
  $s = Ler-Estado
  $desde = Em-Utc $s.desde
  $lista = @(@($s.quem) | Where-Object { $_ })
  $velhas = @($lista | Where-Object { (Em-Utc $_.ini) -le $desde })
  $lista = @(@($velhas | Select-Object -Last 1) + @($lista | Where-Object { (Em-Utc $_.ini) -gt $desde }) + @([pscustomobject]@{ ini = $quando.ToString('o'); kid = $kid }) |
    Sort-Object { Em-Utc $_.ini })
  $s | Add-Member -Force -NotePropertyName quem -NotePropertyValue $lista
  Gravar-Estado $s
}

function Enviar {
  $s = Ler-Estado
  if (-not $s) { throw 'Computador ainda nao ligado. Baixe o arquivo de novo no painel dos pais do GameTask.' }
  $ini = Em-Utc $s.desde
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
  $marcas = @(@($s.quem) | Where-Object { $_ } | ForEach-Object { @{ t = (Em-Utc $_.ini); k = [int]$_.kid } })

  # junta trechos seguidos da mesma pessoa, programa e titulo (pausas menores que 1 minuto)
  $trechos = New-Object System.Collections.ArrayList
  $cur = $null
  foreach ($e in $eventos) {
    if (-not $e.data) { continue }
    $t = Em-Utc $e.timestamp
    $d = [double]$e.duration
    $app = [string]$e.data.app; $tit = [string]$e.data.title
    $k = -1; foreach ($m in $marcas) { if ($m.t -le $t) { $k = $m.k } else { break } }
    if ($cur -and $cur.kid -eq $k -and $cur.app -eq $app -and $cur.title -eq $tit -and ($t - $cur.fim).TotalSeconds -lt 60) {
      $cur.secs += $d; $cur.fim = $t.AddSeconds($d); continue
    }
    $cur = @{ kid = $k; app = $app; title = $tit; ini = $t; fim = $t.AddSeconds($d); secs = $d }
    [void]$trechos.Add($cur)
  }
  $envio = @($trechos | Where-Object { $_.secs -ge 10 -and $_.kid -gt 0 } | ForEach-Object {
    $ti = $_.title; if ($ti.Length -gt 200) { $ti = $ti.Substring(0, 200) }
    @{ start = $_.ini.ToString('o'); secs = [int][Math]::Round($_.secs); app = $_.app; title = $ti; kid = $_.kid }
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

  $s = Ler-Estado # Marcar pode ter mudado a lista
  if ($trechos.Count) { $s.desde = $trechos[$trechos.Count - 1].ini.ToString('o') }
  else { $s.desde = $fim.AddMinutes(-2).ToString('o') }
  Gravar-Estado $s
  return $envio.Count
}

# Pergunta ao GameTask os filhos, o tempo liberado de cada um, se a familia limita o tempo e se os pais abriram o computador
# pelo celular. Guarda no estado (com a hora em que o tempo acaba) para funcionar sem internet. Devolve a resposta ou $null.
function Buscar-Quem([int]$espera = 10) {
  $s = Ler-Estado
  try { $r = Invoke-RestMethod "$($s.base)/api/pc/who" -Headers @{ Authorization = "Bearer $($s.chave)" } -TimeoutSec $espera } catch { return $null }
  $agora = [DateTime]::UtcNow
  $filhos = @(@($r.kids) | Where-Object { $_ } | ForEach-Object { $_ | Add-Member -Force -NotePropertyName ate -NotePropertyValue ($agora.AddSeconds([double]$_.left).ToString('o')) -PassThru })
  $s = Ler-Estado
  $s | Add-Member -Force -NotePropertyName filhos -NotePropertyValue $filhos
  $s | Add-Member -Force -NotePropertyName limite -NotePropertyValue ([bool]$r.limit)
  $s | Add-Member -Force -NotePropertyName perguntar -NotePropertyValue ([string]$(if ($r.ask) { $r.ask } else { 'ask' }))
  $s | Add-Member -Force -NotePropertyName dono -NotePropertyValue ([int]$r.owner)
  Gravar-Estado $s
  return $r
}
# O que os pais escolheram: ask = pergunta quem vai usar | kid = nao pergunta, o tempo vai para o filho do computador | off = nao pergunta nem conta
function Modo { $m = (Ler-Estado).perguntar; if ($m) { [string]$m } else { 'ask' } }
# Ate quando (UTC) o filho pode usar o computador; sem limite na familia = sempre
function Tempo-Ate([int]$kid) {
  $s = Ler-Estado
  if (-not $s.limite) { return [DateTime]::MaxValue }
  $k = @(@($s.filhos) | Where-Object { $_ -and [int]$_.id -eq $kid }) | Select-Object -First 1
  if (-not $k -or -not $k.ate) { return [DateTime]::MinValue }
  return Em-Utc $k.ate
}

# PIN dos pais sem internet: guarda so um resumo (PBKDF2 com sal) dos PINs que ja deram certo com internet, nunca o PIN
function Resumo-Pin([string]$pin, [string]$sal) {
  $k = New-Object Security.Cryptography.Rfc2898DeriveBytes($pin, [Convert]::FromBase64String($sal), 100000)
  [Convert]::ToBase64String($k.GetBytes(32))
}
function PinPais-Confere([string]$pin) {
  foreach ($x in @(@((Ler-Estado).pais) | Where-Object { $_ })) { if ((Resumo-Pin $pin $x.sal) -eq $x.h) { return $true } }
  return $false
}
function Guardar-PinPais([string]$pin) {
  if (PinPais-Confere $pin) { return }
  $b = New-Object byte[] 16; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $sal = [Convert]::ToBase64String($b)
  $s = Ler-Estado
  $lista = @(@(@($s.pais) | Where-Object { $_ } | Select-Object -Last 2) + @([pscustomobject]@{ sal = $sal; h = (Resumo-Pin $pin $sal) }))
  $s | Add-Member -Force -NotePropertyName pais -NotePropertyValue $lista; Gravar-Estado $s
}
# espera sem travar a janela
function Esperar([int]$seg) { $fim = (Get-Date).AddSeconds($seg); while ((Get-Date) -lt $fim) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 } }

# Atualiza sozinho: baixa a versao do GameTask e, se mudou, troca o arquivo (vale na proxima vez que a ponte abrir)
function Atualizar {
  $s = Ler-Estado
  try { $w = New-Object Net.WebClient; $w.Encoding = [Text.Encoding]::UTF8; $novo = $w.DownloadString("$($s.base)/pc/ponte.ps1").TrimStart([char]0xFEFF) } catch { return $false }
  if ($novo -notmatch 'GameTask - ponte com o ActivityWatch') { return $false }
  $velho = (Get-Content $PSCommandPath -Raw -Encoding UTF8).TrimStart([char]0xFEFF)
  if ($novo.Replace("`r`n", "`n") -eq $velho.Replace("`r`n", "`n")) { return $false }
  Set-Content $PSCommandPath -Value $novo -Encoding UTF8 -NoNewline
  return $true
}

# Confere no GameTask o PIN escolhido. Devolve '' (certo), a mensagem de erro, ou $null (sem internet)
function Conferir($s, $pedido) {
  $corpo = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $pedido -Compress))
  try {
    Invoke-RestMethod -Method Post -Uri "$($s.base)/api/pc/who" -Headers @{ Authorization = "Bearer $($s.chave)" } -ContentType 'application/json; charset=utf-8' -Body $corpo -TimeoutSec 10 | Out-Null
    return ''
  } catch {
    $r = $_.Exception.Response
    if (-not $r) { return $null }
    try { return (ConvertFrom-Json (New-Object IO.StreamReader($r.GetResponseStream(), [Text.Encoding]::UTF8)).ReadToEnd()).error } catch { return 'Não deu certo. Tente de novo.' }
  }
}

# A janela "Quem vai usar o computador?": cobre a tela ate alguem responder. Devolve o kid (0 = responsavel)
function Perguntar([string]$aviso) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  [void](Buscar-Quem 10) # sem internet: fica a lista (e o tempo) da ultima vez
  $s = Ler-Estado
  $filhos = @(@($s.filhos) | Where-Object { $_ })
  $amarelo = [Drawing.Color]::FromArgb(255, 209, 102)

  $navy = [Drawing.Color]::FromArgb(27, 31, 59)
  $fonte = { param($tam, $negrito) New-Object Drawing.Font('Segoe UI', $tam, $(if ($negrito) { [Drawing.FontStyle]::Bold } else { [Drawing.FontStyle]::Regular })) }
  $f = New-Object Windows.Forms.Form
  $f.FormBorderStyle = 'None'; $f.WindowState = 'Maximized'; $f.TopMost = $true; $f.ShowInTaskbar = $false
  $f.BackColor = $navy; $f.ForeColor = [Drawing.Color]::White; $f.Text = 'GameTask'
  $script:resposta = $null; $script:alvo = $null
  # so fecha respondendo (desligar ou sair do Windows continua funcionando)
  $f.Add_FormClosing({ if ($_.CloseReason -eq 'UserClosing' -and $null -eq $script:resposta) { $_.Cancel = $true } })

  $p = New-Object Windows.Forms.Panel; $p.Size = New-Object Drawing.Size(760, 460); $f.Controls.Add($p)
  $centro = { $p.Left = [Math]::Max(0, ($f.ClientSize.Width - $p.Width) / 2); $p.Top = [Math]::Max(0, ($f.ClientSize.Height - $p.Height) / 2) }
  $f.Add_Resize($centro); $f.Add_Shown({ & $centro; $f.Activate() })
  $novo = { param($tipo, $txt, $tam, $neg, $x, $y, $w, $h) $c = New-Object "Windows.Forms.$tipo"; $c.Text = $txt; $c.Font = & $fonte $tam $neg
    $c.SetBounds($x, $y, $w, $h); $p.Controls.Add($c); $c }

  $titulo = & $novo Label 'Quem vai usar o computador?' 26 $true 0 0 760 56; $titulo.TextAlign = 'MiddleCenter'
  $sub = & $novo Label 'O tempo de cada um aparece no GameTask.' 13 $false 0 58 760 30; $sub.TextAlign = 'MiddleCenter'; $sub.ForeColor = [Drawing.Color]::Silver
  $lista = New-Object Windows.Forms.FlowLayoutPanel; $lista.SetBounds(0, 110, 760, 330); $p.Controls.Add($lista)

  # PIN (responsavel sempre; filho so se os pais deram um PIN a ele)
  $pinBox = New-Object Windows.Forms.Panel; $pinBox.SetBounds(180, 110, 400, 300); $pinBox.Visible = $false; $p.Controls.Add($pinBox)
  $mk = { param($tipo, $txt, $tam, $neg, $x, $y, $w, $h) $c = New-Object "Windows.Forms.$tipo"; $c.Text = $txt; $c.Font = & $fonte $tam $neg
    $c.SetBounds($x, $y, $w, $h); $pinBox.Controls.Add($c); $c }
  $pinTit = & $mk Label '' 16 $true 0 0 400 34; $pinTit.TextAlign = 'MiddleCenter'
  $pin = & $mk TextBox '' 24 $false 100 44 200 50; $pin.UseSystemPasswordChar = $true; $pin.TextAlign = 'Center'; $pin.MaxLength = 8
  $erro = & $mk Label '' 12 $false 0 104 400 30; $erro.TextAlign = 'MiddleCenter'; $erro.ForeColor = [Drawing.Color]::FromArgb(255, 150, 150)
  $entrar = & $mk Button 'Entrar' 14 $true 60 140 135 50; $entrar.BackColor = [Drawing.Color]::FromArgb(80, 200, 120); $entrar.ForeColor = $navy; $entrar.FlatStyle = 'Flat'
  $voltar = & $mk Button 'Voltar' 14 $false 205 140 135 50; $voltar.FlatStyle = 'Flat'

  # Enter só vale na tela do PIN; na lista, só o clique escolhe (uma tecla apertada sem querer não escolhe ninguém)
  if ($aviso) { $sub.Text = $aviso; $sub.ForeColor = $amarelo }
  $mostrarLista = { $f.AcceptButton = $null; $script:alvo = $null; $pinBox.Visible = $false; $lista.Visible = $true; $sub.Text = 'O tempo de cada um aparece no GameTask.'; $sub.ForeColor = [Drawing.Color]::Silver }
  $voltar.Add_Click($mostrarLista)
  $f.KeyPreview = $true
  $f.Add_KeyDown({ if ($_.KeyCode -eq 'Escape' -and $pinBox.Visible) { & $mostrarLista } })
  $entrar.Add_Click({
    $a = $script:alvo
    if (-not $a) { return }
    $pedido = if ($a.kid -eq 0) { @{ parent = $true; pin = $pin.Text } } else { @{ kid = $a.kid; pin = $pin.Text } }
    $erro.Text = 'Conferindo...'; $f.Refresh()
    $r = Conferir $s $pedido
    # responsavel sem resposta: o Wi-Fi pode estar voltando (o computador acabou de acordar); tenta por uns 20 s
    $n = 0
    while ($null -eq $r -and $a.kid -eq 0 -and $n -lt 5) { $n++; $erro.Text = 'Conectando à internet...'; $f.Refresh(); Esperar 4; $r = Conferir $s $pedido }
    if ($r -eq '' -and $a.kid -eq 0) { Guardar-PinPais $pin.Text }
    if ($null -eq $r -and $a.kid -eq 0 -and (PinPais-Confere $pin.Text)) { $r = '' } # sem internet: PIN que ja deu certo antes
    # shortcut: sem internet o PIN do filho nao e conferido (so o dos pais); se virar problema, guardar o resumo como o dos pais
    if ($r -eq '' -or ($null -eq $r -and $a.kid -gt 0)) { $script:resposta = $a.kid; $f.Close(); return }
    $erro.Text = $(if ($null -eq $r) { 'Sem internet. Confira o Wi-Fi e tente de novo.' } else { $r })
    $pin.Text = ''; $pin.Focus()
  })
  $escolher = { param($kid, $nome, $comPin)
    if ($kid -gt 0 -and (Tempo-Ate $kid) -le [DateTime]::UtcNow) {
      [void](Buscar-Quem 5) # os pais podem ter acabado de liberar
      if ((Tempo-Ate $kid) -le [DateTime]::UtcNow) { $sub.Text = "Sem tempo liberado para $nome no computador. Peça aos pais no GameTask."; $sub.ForeColor = $amarelo; return }
    }
    if (-not $comPin) { $script:resposta = $kid; $f.Close(); return }
    $script:alvo = @{ kid = $kid }
    $pinTit.Text = $(if ($kid -eq 0) { 'PIN dos pais' } else { "PIN de $nome" })
    $erro.Text = ''; $pin.Text = ''; $lista.Visible = $false; $pinBox.Visible = $true; $sub.Text = $nome; $f.AcceptButton = $entrar; $pin.Focus()
  }
  $botao = { param($nome, $cor, $kid, $comPin, $linha2)
    $b = New-Object Windows.Forms.Button; $b.Text = $(if ($linha2) { "$nome`n$linha2" } else { $nome }); $b.Font = & $fonte $(if ($linha2) { 15 } else { 18 }) $true; $b.Size = New-Object Drawing.Size(240, 96)
    $b.Margin = New-Object Windows.Forms.Padding(5); $b.FlatStyle = 'Flat'; $b.BackColor = $cor; $b.ForeColor = $navy; $b.Cursor = 'Hand'; $b.TabStop = $false
    $b.Tag = @{ kid = $kid; nome = $nome; pin = $comPin }
    $b.Add_Click({ $t = $this.Tag; & $escolher $t.kid $t.nome $t.pin })
    $lista.Controls.Add($b)
  }
  foreach ($k in $filhos) {
    $cor = [Drawing.Color]::FromArgb(255, 209, 102); try { $cor = [Drawing.ColorTranslator]::FromHtml([string]$k.color) } catch {}
    $l2 = $null
    if ($s.limite) { $ate = Tempo-Ate ([int]$k.id); $l2 = $(if ($ate -gt [DateTime]::UtcNow) { 'liberado até ' + $ate.ToLocalTime().ToString('HH:mm') } else { 'sem tempo' }) }
    & $botao ([string]$k.name) $cor ([int]$k.id) ([bool]$k.has_pin) $l2
  }
  & $botao 'Responsável' ([Drawing.Color]::FromArgb(200, 205, 230)) 0 $true

  # os pais podem abrir pelo celular (GameTask: liberar tempo ou "Abrir o computador para mim"): confere a cada 10 s
  $olhar = New-Object Windows.Forms.Timer; $olhar.Interval = 10000
  $olhar.Add_Tick({ $r = Buscar-Quem 4
    if ($r -and $null -ne $r.open) { $script:resposta = [int]$r.open; $f.Close() }
    elseif ($r -and $r.ask -eq 'off') { $script:resposta = 0; $f.Close() } # os pais desligaram a pergunta pelo celular
    elseif ($r -and $r.ask -eq 'kid') { $script:resposta = [int]$r.owner; $f.Close() } })
  $olhar.Start()

  # fica por cima: se minimizarem ou outra janela passar na frente, volta
  $relogio = New-Object Windows.Forms.Timer; $relogio.Interval = 1500
  $relogio.Add_Tick({ $f.TopMost = $true; if ($f.WindowState -ne 'Maximized') { $f.WindowState = 'Maximized' }; if (-not $f.ContainsFocus) { $f.Activate() } })
  $relogio.Start()
  [void]$f.ShowDialog()
  $relogio.Stop(); $olhar.Stop(); $f.Dispose()
  if ($null -eq $script:resposta) { return -1 }
  return [int]$script:resposta
}

# Para a ponte que estiver rodando (menos esta)
function Parar-Ponte {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*GameTask\ponte.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Remover) {
  Unregister-ScheduledTask -TaskName $Tarefa -Confirm:$false -ErrorAction SilentlyContinue
  Parar-Ponte
  Remove-Item $Pasta -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host 'GameTask desligado deste computador.'
  return
}

if ($Instalar) {
  if (-not $Chave -or -not $Base) { Write-Host 'Faltou a chave. Baixe o arquivo de novo no painel dos pais do GameTask.' -ForegroundColor Red; return }
  Parar-Ponte
  # comeca de agora: antes, ninguem disse quem estava usando
  Gravar-Estado ([pscustomobject]@{ chave = $Chave; base = $Base.TrimEnd('/'); desde = [DateTime]::UtcNow.ToString('o'); quem = @() })

  # a tarefa chama a ponte escondida (sem piscar janela) a cada 5 min, nesta conta do Windows, sem administrador
  $vbs = Join-Path $Pasta 'rodar.vbs'
  $ps1 = Join-Path $Pasta 'ponte.ps1'
  Set-Content $vbs -Encoding ASCII -Value ('CreateObject("WScript.Shell").Run "powershell -NoProfile -ExecutionPolicy Bypass -File ""' + $ps1 + '""", 0, False')
  $acao = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '"')
  $quando = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $ajustes = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $Tarefa -Action $acao -Trigger $quando -Settings $ajustes -Description 'Pergunta quem usa o computador e manda para o GameTask o tempo de cada filho (ActivityWatch).' -Force | Out-Null

  try {
    Invoke-RestMethod -Method Post -Uri "$($Base.TrimEnd('/'))/api/pc/usage" -Headers @{ Authorization = "Bearer $Chave" } -ContentType 'application/json' -Body '{"events":[]}' -TimeoutSec 30 | Out-Null
  } catch { Write-Host ('Nao consegui falar com o GameTask agora: ' + $_.Exception.Message) -ForegroundColor Yellow; return }
  Start-Process wscript.exe -ArgumentList ('"' + $vbs + '"')
  Write-Host ''
  Write-Host 'Pronto! Este computador esta ligado ao GameTask.' -ForegroundColor Green
  Write-Host 'Agora ele pergunta quem vai usar. O responsavel entra com o PIN dos pais.'
  try { Invoke-RestMethod "$AW/info" -TimeoutSec 5 | Out-Null } catch {
    Write-Host 'O ActivityWatch nao esta aberto: abra ele (e deixe abrir junto com o Windows).' -ForegroundColor Yellow
  }
  Write-Host ''
  return
}

# --- rodando: uma so por conta do Windows ---
$trava = New-Object Threading.Mutex($false, 'Local\GameTaskPonte')
try { if (-not $trava.WaitOne(0)) { return } } catch [Threading.AbandonedMutexException] { } # a anterior foi fechada: fica com ela
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class GtOcioso {
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII l);
  public static double Segundos() { var l = new LII(); l.cbSize = 8; GetLastInputInfo(ref l); return unchecked((uint)Environment.TickCount - l.dwTime) / 1000.0; }
}
// volume do que esta tocando agora (0 a 1): filme ou video tocando conta como alguem usando
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class GtEnum { }
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IGtEnum { [PreserveSig] int EnumAudioEndpoints(int f, int m, out IntPtr d); [PreserveSig] int GetDefaultAudioEndpoint(int f, int r, out IGtDev d); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IGtDev { [PreserveSig] int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IGtMedidor { [PreserveSig] int GetPeakValue(out float p); }
public static class GtSom {
  public static float Pico() {
    try {
      IGtDev d; if (((IGtEnum)new GtEnum()).GetDefaultAudioEndpoint(0, 1, out d) != 0 || d == null) return 0;
      Guid g = typeof(IGtMedidor).GUID; object o; if (d.Activate(ref g, 23, IntPtr.Zero, out o) != 0) return 0;
      float p; ((IGtMedidor)o).GetPeakValue(out p); return p;
    } catch { return 0; }
  }
}
'@
if (-not (Ler-Estado)) { return }

try { [void](Atualizar) } catch { }
[void](Buscar-Quem 10) # sem internet: fica a escolha da ultima vez

$quem = -1; $parado = $true; $antes = [DateTime]::UtcNow; $ultimo = [DateTime]::MinValue
$ate = [DateTime]::MaxValue; $olhou = [DateTime]::UtcNow; $aviso = ''; $atualizou = [DateTime]::UtcNow; $somEm = [DateTime]::MinValue
$modo = Modo
Marcar -1 $antes
while ($true) {
  $agora = [DateTime]::UtcNow
  $ocio = [GtOcioso]::Segundos()
  # shortcut: qualquer som conta (musica esquecida tocando segura quem estava); se virar problema, olhar so o navegador/player
  if ([GtSom]::Pico() -gt 0.01) { $somEm = $agora }
  $semUso = [Math]::Min($ocio, ($agora - $somEm).TotalSeconds)
  $limite = if ($quem -eq 0) { $OcioPais } else { $OcioFilho }
  if (($agora - $antes).TotalSeconds -gt 120 -and -not $parado) { $parado = $true; $quem = -1; Marcar -1 $antes } # voltou da suspensao
  elseif (-not $parado -and $semUso -ge $limite) { $parado = $true; $quem = -1; Marcar -1 $agora.AddSeconds(-$semUso) }
  elseif ($quem -gt 0 -and $agora -ge $ate) { # acabou o tempo liberado do filho: volta a perguntar quem e
    $parado = $true; $quem = -1; Marcar -1 $agora; $aviso = 'Acabou o tempo liberado no computador. Peça mais aos pais no GameTask.'
  }
  if ($parado -and $ocio -lt 10) {
    $parado = $false
    $modo = Modo
    if ($modo -eq 'off') { $quem = 0 } # nao conta (como o responsavel)
    elseif ($modo -eq 'kid') { $quem = [int](Ler-Estado).dono }
    else { try { $quem = Perguntar $aviso } catch { $quem = -1 }; $modo = Modo }
    $aviso = ''
    # shortcut: sem perguntar, o limite de tempo liberado nao vale (so a janela segura); se pedirem, bloquear o filho do computador sem tempo
    $ate = if ($quem -gt 0 -and $modo -eq 'ask') { Tempo-Ate $quem } else { [DateTime]::MaxValue }
    Marcar $quem ([DateTime]::UtcNow)
    $olhou = [DateTime]::UtcNow
  }
  # a cada minuto: os pais mudaram se pergunta? deram mais tempo (ou tiraram) para o filho que esta usando?
  if (([DateTime]::UtcNow - $olhou).TotalSeconds -ge 60) {
    $olhou = [DateTime]::UtcNow
    if (Buscar-Quem 5) {
      if ((Modo) -ne $modo -and -not $parado) { $parado = $true; $quem = -1; Marcar -1 ([DateTime]::UtcNow) } # vale ja: pergunta (ou nao) de novo
      elseif ($quem -gt 0 -and $modo -eq 'ask') { $ate = Tempo-Ate $quem }
    }
  }
  if (([DateTime]::UtcNow - $ultimo).TotalMinutes -ge 5) {
    $ultimo = [DateTime]::UtcNow
    try { Invoke-RestMethod "$AW/info" -TimeoutSec 5 | Out-Null; Enviar | Out-Null } catch { }
  }
  # versao nova do GameTask: com ninguem usando, fecha; a tarefa agendada abre a nova em ate 5 min
  if (([DateTime]::UtcNow - $atualizou).TotalHours -ge 6) {
    $atualizou = [DateTime]::UtcNow
    $nova = $false; try { $nova = Atualizar } catch { }
    if ($nova -and $parado) { return }
  }
  $antes = [DateTime]::UtcNow
  Start-Sleep -Seconds 5
}
