# Design — GameTask

Mundo: **lobby de jogo mobile** (régua de acabamento: Brawl Stars, Clash, Nintendo). Claro, saturado, de dia — é usado na sala de casa, não num quarto escuro.

## Tokens (public/css/game.css `:root`)
- **Contorno**: `--navy #0d1b4c`. Todo elemento pressionável tem borda navy de 3px e um "lábio" inferior (`--lip: 0 6px 0 navy`) que afunda no `:active`.
- **Céu do lobby**: `--sky-1 #4aa8ff` → `--sky-2 #2a6cf0` → `--sky-3 #1d3fb8` (gradiente radial vindo do topo), raios giratórios suaves + listras diagonais a 4,5%.
- **Ação**: amarelo `--yellow #ffd21f` (principal/pagar), verde `--green #3bd15f` (concluir/confirmar), vermelho `--red #ff4d5e` (perigo), branco "ghost" (secundário).
- **Recompensas**: azul-ciano = tempo de tela; rosa `--pink` = metas/trilha; ouro = moedas.
- **Cores dos heróis**: `#ff4fae #ff8a1f #3bd15f #8b5bff #19c3c9 #ff4d5e #f5b800`.
- **Painel dos pais**: visual próprio, de ferramenta de adulto (ver a seção "Painel dos pais" no fim).

## Tipografia (self-hosted em public/fonts)
- **Lilita One**: títulos, números, botões. Sobre o céu, branco com contorno navy (`.stroke`, `.stroke-sm`).
- **Nunito** (variável, 700–900): todo o texto de leitura. Números em `tabular-nums`.

## Ícones
Microsoft Fluent Emoji 3D (MIT) em `public/img/3d/<slug>.png`. Nunca usar emoji do sistema. O banco guarda o slug (`fox`, `bed`, `game`…); `slug()` em app.js converte emojis antigos. Chrome de UI (voltar, som, apagar) = SVG inline com traço arredondado.

## Componentes
- `.btn` (+ `.green .blue .red .ghost .sm .round`), `.pill` (moeda acoplada no topo), `.hero` (card de seleção com o personagem saindo pela borda), `.mission` (tile de ícone + chips de recompensa + ação), `.segs` (XP do dia, um segmento por missão: cheio/listrado/vazio), `.track` (trilha de troféus da meta), `.panel` (vidro navy sobre o céu), `.sheet` (formulário que sobe de baixo no celular e centraliza no desktop), `.burst` (celebração em tela cheia), `.keypad` (PIN).

## Peso visual
Contornos de 2px, lábio de 4px nos botões (3px nos pequenos), contorno de texto 3,5px nos títulos e 2,5px nos menores. Não engrossar: o responsável achou a versão de 3–4px exagerada.

## Movimento
Mola com overshoot (`--spring`) para entrar e pressionar; `--out` para barras e trilhas. Momento-assinatura: ao tocar "Concluí!", a missão vira "Feito!" e as moedas voam do tile até o contador, que sobe contando. Para a criança, pendente = feito; a aprovação só aparece no painel dos pais (rejeitada vira "Refazer" e o ganho sai). Personagens flutuam devagar. Tudo é desligado com `prefers-reduced-motion`.

## Painel dos pais (e do dono)
Os pais pediram um visual sóbrio: o painel é ferramenta, não jogo. Vale só enquanto `.admin` está na tela (`html:has(.admin)` em game.css), incluindo as janelas abertas a partir dele; a tela das crianças não muda.
- **Fonte**: a do sistema (Roboto no Android), peso normal 400; 500 em títulos de linha e botões, 600 em títulos de seção. Nada de Lilita One nem contorno de texto.
- **Cores** (tokens `--a-*`): fundo `#f4f5f7`, superfícies brancas, linhas `#e4e7ec` de 1px, texto `#1d2433` / `#5d6676`. Azul `#2a62d9` só para aba ativa, seleção e foco; verde `#16a34a` só para a ação principal (Aprovar, Nova tarefa, Salvar); vermelho para apagar.
- **Botões**: 32–38px de altura, raio 8px, borda de 1px, sem gradiente nem "degrau". Um verde por tela sempre que possível.
- **Abas**: ícones de traço fino (SVG, `TAB_SVG` em app.js). No celular, barra embaixo com risco azul sobre a aba ativa; na tela larga, sublinhado.
- **Listas**: linhas separadas por 1px; Ajustes é uma lista única (como nas configurações do celular), não um cartão por item.
- **Ícones de conteúdo**: os 3D das tarefas, prêmios e filhos ficam (são escolha da família), menores (28px).

