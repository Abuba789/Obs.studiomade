# OBS Studio Web

O painel Black & Xbox Green usa os estados e as métricas do OBS no dashboard. O bloqueio de fonte é sincronizado com o cadeado da cena nativa. O editor e o AI Video Enhancer compartilham a paleta escura na janela do OBS, onde continuam disponíveis a timeline e a comparação de vídeo.

## Executar no Windows

1. Na versão modificada do OBS, abra **Ferramentas → Configurações do servidor WebSocket**. Ative o servidor e a autenticação e defina uma senha. A porta padrão é 4455.
2. Encerre essa instância e inicie o OBS com o argumento `--web-control`.
3. Abra `http://localhost:4455/` no Chrome, Edge ou Firefox. Se tiver escolhido outra porta, use-a na URL. Informe a senha do servidor WebSocket na seção **Configurações**.
4. Para desativar apenas o painel, inicie o OBS sem `--web-control`. Na janela de configurações do OBS também é possível desativar o servidor inteiro.

A partir da raiz do repositório, em um ambiente com as dependências do preset Windows instaladas:

```powershell
cmake --preset windows-x64 -B build_x64_local -T v145
$env:_CL_ = '/MP2'
cmake --build build_x64_local --config RelWithDebInfo --parallel 1
Push-Location build_x64_local/rundir/RelWithDebInfo/bin/64bit
try { .\obs64.exe --web-control } finally { Pop-Location }
```

## Arquitetura

- **OBS e libobs.** Captura, composição, áudio, gravação e transmissão são executados pelo OBS. As saídas usam o perfil ativo. A lista de cenas segue a ordem do frontend Qt e a janela nativa continua disponível.
- **HTTP e WebSocket.** O próprio plugin `obs-websocket` entrega os recursos Qt incorporados ao binário e disponibiliza o RPC v5 em `/web/control`. O modo web limita o listener a IPv4 loopback, valida Host e Origin e exige o desafio nativo com a senha do OBS. A sessão web só admite as operações do painel e não recebe configurações privadas das fontes nem informações de credenciais do perfil. A porta é a configurada no OBS. O modo web é opcional e restringe clientes WebSocket remotos durante essa execução.
- **Interface.** HTML, CSS e JavaScript sem dependências adicionais. Eventos do OBS sincronizam a interface. A reconexão usa a senha mantida na memória da aba e busca um novo estado após cada conexão.
- **Upload de mídia.** O painel aceita imagens e vídeos por seleção, arrastar/soltar ou colagem, sem o antigo limite de 8 MB. O servidor WebSocket aceita mensagens de até 256 MiB (aproximadamente 192 MiB por arquivo devido à codificação base64). O OBS grava os arquivos em `Vídeos/OBS Web Media` e cria a fonte na cena selecionada; a mídia permanece local ao computador que executa o OBS.
- **Prévia.** Quadros JPEG sucessivos da textura de programa do libobs são dimensionados e codificados no OBS. O navegador solicita um quadro por vez e pausa a coleta quando a aba fica oculta. Esse caminho reutiliza o renderizador de captura existente e privilegia a implementação local simples. Um transporte WebRTC seria o caminho para taxa de quadros maior e áudio na prévia.
- **Editor integrado.** A futura integração deve usar operações limitadas sobre o projeto e os jobs nativos. A timeline e os clipes pertencem a `EditorProject`. Reprodução, legendas e exportação passam por `EditorPreview`, `SpeechRecognition`, `SubtitleExporter` e `VideoEnhancer`. O protocolo web reserva as operações do editor para uma fase posterior que extraia essas chamadas de `EditorWindow`, publique progresso e trate cancelamento. O painel atual não oferece controles de editor.
- **Rede.** A interface usa HTTP e WebSocket apenas em loopback. Para uso de outro computador, um túnel autenticado pode encaminhar a mesma porta do loopback do cliente para o loopback da máquina do OBS. O navegador continua usando `http://localhost:4455/` quando essa é a porta configurada. Publicação direta em LAN e HTTPS integrado ainda não foram implementados.

### Integração futura com o editor

O primeiro passo é compartilhar um controlador nativo de projetos entre `EditorWindow` e o protocolo web. Esse controlador deve serializar as alterações na thread do editor e publicar a revisão do projeto. A interface pode então apresentar clipes e pistas por ID e enviar operações de corte, divisão, texto, áudio e revisão de legendas. Importação e destino de exportação podem ser selecionados pelo operador na máquina do OBS. A prévia da timeline precisa de um canal separado da saída de programa. Reconhecimento de fala, exportação e melhoria em 1080p, 1440p e 4K devem expor jobs com progresso e cancelamento, executados pelas rotinas nativas.

## Testes

Com o OBS configurado para acesso web, execute a partir da raiz:

```powershell
powershell -ExecutionPolicy Bypass -File test/web-control/smoke.ps1 -Port 4455
```

Use `-TestRecording` em um perfil descartável com codificador e pasta de gravação configurados para testar o ciclo completo e confirmar o arquivo gerado. O teste cria cenas e fontes temporárias na coleção ativa, verifica permissões e remove as cenas ao terminar.

Use `-TestStreaming` somente com um perfil de teste apontado para um receptor RTMP local. A opção inicia uma transmissão real, verifica o envio de bytes e encerra a saída.

A validação em Windows passou com um perfil descartável, uma gravação MKV usando x264 e um receptor RTMP local. Chrome e Edge passaram nos testes de dashboard, navegação, prévia, reconexão e bloqueio de fonte em janelas Full HD, 2K, 4K e no formato de tablet. Firefox e dispositivos físicos de captura permanecem sem validação neste ambiente.

## Mapa do código

| Caminho | Responsabilidade |
| --- | --- |
| `frontend/web-control/index.html`, `style.css`, `control.js` | Interface, autenticação por desafio, reconexão, pedidos, eventos e renderização da prévia |
| `plugins/obs-websocket/CMakeLists.txt`, `src/forms/web-control.qrc` no submódulo | Empacotamento dos arquivos web no plugin |
| `plugins/obs-websocket/src/websocketserver/` | Servidor do painel, sessão web, validação e escopo de RPC e eventos |
| `plugins/obs-websocket/src/requesthandler/RequestHandler_{Scenes,Sources,Filters}.cpp` | Duplicação e ordem de cenas, quadros de programa e filtro de ganho |
| `frontend/obs-main.cpp`, `frontend/OBSStudioAPI.*`, `frontend/api/obs-frontend-*`, `frontend/widgets/OBSBasic*` | Opção de inicialização e reuso do modelo nativo para mover cenas |
| `test/web-control/smoke.ps1` | Testes de HTTP, autenticação, sincronização, cenas, fontes, prévia, áudio e saídas |

As mudanças em `plugins/obs-websocket` pertencem ao submódulo. Ao versionar a integração, inclua o commit do submódulo e sua referência no repositório principal.
