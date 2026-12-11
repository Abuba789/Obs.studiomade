"use strict";

const el = id => document.getElementById(id);
const state = { scene: null, scenes: [], record: {}, stream: {}, channels: new Map() };
const subscriptions = 2 | 4 | 8 | 64 | 128 | 65536 | 524288;
let socket, password, online = false, reconnectTimer, previewTimer, statsTimer, errorTimer;
let retry = 1000;
let pending = new Map();
let sceneRevision = 0, itemsRevision = 0, mixerRevision = 0;
let streamSample;
let previewLastAt = -Infinity;
let selectedSource;
const metrics = ["recordMetric", "streamMetric", "fpsMetric", "bitrateMetric", "cpuMetric", "memoryMetric", "outputMetric"];
const hostedOnPages = location.hostname.endsWith(".github.io");

function report(error) {
  clearTimeout(errorTimer);
  el("error").textContent = error.message || String(error);
  el("error").hidden = false;
  errorTimer = setTimeout(() => { el("error").hidden = true; }, 6000);
}

function request(requestType, requestData = {}) {
  if (!online) return Promise.reject(new Error("Conecte-se ao OBS."));
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error("O OBS demorou para responder a " + requestType + "."));
    }, 5000);
    pending.set(requestId, { resolve, reject, timeout });
    try {
      socket.send(JSON.stringify({ op: 6, d: { requestId, requestType, requestData } }));
    } catch (error) {
      clearTimeout(timeout);
      pending.delete(requestId);
      reject(error);
    }
  });
}

async function digest(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function setStatus(message, connected = false) {
  online = connected;
  el("status").textContent = message;
  el("status").dataset.connected = String(connected);
  el("status").dataset.connecting = String(!connected && Boolean(password));
  el("previewConnection").dataset.connected = String(connected);
  el("previewConnection").textContent = connected ? "Conectado" : "Offline";
  for (const button of document.querySelectorAll("[data-online]")) button.disabled = !connected;
  el("disconnect").disabled = !socket && !password;
  el("connect").disabled = connected;
  el("password").disabled = connected;
  el("expand").disabled = !connected || !document.fullscreenEnabled;
  for (const id of ["sceneUp", "sceneDown"]) el(id).disabled = true;
  drawOutputs();
}

function resetDashboard() {
  state.scene = null;
  state.scenes = [];
  state.record = {};
  state.stream = {};
  state.channels.clear();
  selectedSource = undefined;
  streamSample = null;
  previewLastAt = -Infinity;
  el("activeScene").textContent = "Aguardando conexão";
  for (const id of ["sceneList", "sourceList", "mixer"]) el(id).replaceChildren();
  for (const id of metrics) el(id).textContent = "—";
  el("previewFps").textContent = "";
  el("videoInfo").textContent = "";
  el("frame").removeAttribute("src");
  el("frame").hidden = true;
  el("previewStatus").hidden = false;
  el("previewStatus").textContent = "Conecte-se para visualizar a saída do OBS.";
  if (el("editor").open) el("editor").close();
}

function stopConnection() {
  clearTimeout(reconnectTimer);
  clearTimeout(previewTimer);
  clearTimeout(statsTimer);
  for (const entry of pending.values()) {
    clearTimeout(entry.timeout);
    entry.reject(new Error("Conexão com o OBS encerrada."));
  }
  pending.clear();
  const previous = socket;
  socket = null;
  previous?.close();
  resetDashboard();
}

function connect() {
  stopConnection();
  const host = hostedOnPages ? el("obsHost").value.trim() : location.hostname;
  const port = hostedOnPages ? Number(el("obsPort").value) : Number(location.port || 80);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    setStatus("Informe um endereço e uma porta válidos para o OBS.");
    return;
  }
  const ws = new WebSocket("ws://" + host + ":" + port + "/web/control", "obswebsocket.json");
  socket = ws;
  setStatus("Conectando…");
  ws.addEventListener("close", event => {
    if (ws !== socket) return;
    stopConnection();
    if (event.code === 4009) {
      password = undefined;
      setStatus("Senha recusada pelo OBS.");
      el("password").focus();
      return;
    }
    setStatus(hostedOnPages ? "OBS indisponível em " + host + ":" + port + ". Verifique o servidor e a porta." : "OBS indisponível. Reconectando…");
    reconnectTimer = setTimeout(connect, retry);
    retry = Math.min(retry * 2, 10000);
  });
  ws.addEventListener("message", async event => {
    if (ws !== socket) return;
    try {
      const { op, d } = JSON.parse(event.data);
      if (op === 0) {
        if (!d.authentication) throw new Error("Ative a autenticação no OBS.");
        const { salt, challenge } = d.authentication;
        const authentication = await digest(await digest(password + salt) + challenge);
        if (ws === socket) ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, authentication, eventSubscriptions: subscriptions } }));
      } else if (op === 2) {
        retry = 1000;
        setStatus("Conectado ao OBS", true);
        run(refreshScenes);
        run(refreshMixer);
        run(async () => {
          const video = await request("GetVideoSettings");
          if (ws !== socket) return;
          el("outputMetric").textContent = video.outputWidth + " × " + video.outputHeight;
          el("videoInfo").textContent = "Base " + video.baseWidth + " × " + video.baseHeight +
            " · Saída " + video.outputWidth + " × " + video.outputHeight;
        });
        pollStats(ws);
        pollPreview(ws);
      } else if (op === 5) {
        handleEvent(d.eventType, d.eventData);
      } else if (op === 7) {
        const entry = pending.get(d.requestId);
        if (!entry) return;
        pending.delete(d.requestId);
        clearTimeout(entry.timeout);
        if (d.requestStatus.result) entry.resolve(d.responseData || {});
        else entry.reject(new Error(d.requestStatus.comment || d.requestType + " falhou (" + d.requestStatus.code + ")."));
      }
    } catch (error) {
      if (ws === socket) report(error);
    }
  });
}

function run(fn) {
  return Promise.resolve().then(fn).catch(report);
}

function button(label, action) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.addEventListener("click", () => run(action));
  return node;
}

function openEditor(title, fields, apply) {
  el("dialogTitle").textContent = title;
  el("fields").replaceChildren(...fields.map(field => {
    const label = document.createElement("label");
    label.textContent = field.label;
    let input;
    if (field.options) {
      input = document.createElement("select");
      for (const [value, text] of field.options) input.add(new Option(text, value));
    } else {
      input = document.createElement("input");
      input.type = field.type || "text";
      input.required = field.required ?? true;
      input.maxLength = 1024;
      if (input.type === "number") input.step = "any";
    }
    input.name = field.name;
    input.value = field.value ?? input.value;
    label.append(input);
    return label;
  }));
  el("editorForm").onsubmit = event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    el("editor").close();
    run(() => apply(data));
  };
  el("editor").showModal();
}

async function refreshScenes() {
  const revision = ++sceneRevision;
  const result = await request("GetSceneList");
  if (revision !== sceneRevision || !online) return;
  state.scenes = result.scenes.slice().sort((a, b) => b.sceneIndex - a.sceneIndex);
  state.scene = result.currentProgramSceneUuid;
  el("activeScene").textContent = result.currentProgramSceneName || "Sem cena ativa";
  el("sceneList").replaceChildren(...state.scenes.map(scene => {
    const node = button(scene.sceneName, async () => {
      await request("SetCurrentProgramScene", { sceneUuid: scene.sceneUuid });
      await refreshScenes();
    });
    node.className = "scene";
    node.setAttribute("aria-current", String(scene.sceneUuid === state.scene));
    return node;
  }));
  for (const id of ["renameScene", "copyScene", "removeScene", "newSource"]) el(id).disabled = !state.scene;
  const index = state.scenes.findIndex(scene => scene.sceneUuid === state.scene);
  el("sceneUp").disabled = index <= 0;
  el("sceneDown").disabled = index < 0 || index >= state.scenes.length - 1;
  await refreshItems();
}

function activeScene() {
  return state.scenes.find(scene => scene.sceneUuid === state.scene);
}

async function refreshItems() {
  const sceneUuid = state.scene;
  const revision = ++itemsRevision;
  if (!sceneUuid) {
    el("sourceList").replaceChildren();
    return;
  }
  const { sceneItems } = await request("GetSceneItemList", { sceneUuid });
  if (revision !== itemsRevision || sceneUuid !== state.scene || !online) return;
  const items = sceneItems.slice().sort((a, b) => b.sceneItemIndex - a.sceneItemIndex);
  if (!items.some(item => selectedSource === sceneUuid + ":" + item.sceneItemId)) selectedSource = undefined;
  el("sourceList").replaceChildren(...items.map((item, index) => {
    const row = document.createElement("div");
    row.className = "source-row";
    const sourceKey = sceneUuid + ":" + item.sceneItemId;
    row.dataset.visible = String(item.sceneItemEnabled);
    row.dataset.selected = String(selectedSource === sourceKey);
    const title = button(item.sourceName, () => {
      selectedSource = sourceKey;
      for (const other of el("sourceList").children) {
        other.dataset.selected = String(other === row);
        other.querySelector(".source-title").setAttribute("aria-pressed", String(other === row));
      }
    });
    title.className = "source-title";
    title.setAttribute("aria-pressed", row.dataset.selected);
    const icon = document.createElement("span");
    icon.className = "source-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = item.sceneItemEnabled ? "◆" : "◇";
    title.prepend(icon);
    const actions = document.createElement("div");
    actions.className = "actions";
    const identity = { sceneUuid, sceneItemId: item.sceneItemId };
    const update = async (type, data) => {
      await request(type, { ...identity, ...data });
      await refreshItems();
    };
    const up = button("Subir", () => update("SetSceneItemIndex", { sceneItemIndex: items[index - 1].sceneItemIndex }));
    const down = button("Descer", () => update("SetSceneItemIndex", { sceneItemIndex: items[index + 1].sceneItemIndex }));
    up.disabled = index === 0;
    down.disabled = index === items.length - 1;
    const transform = button("Transformar", () => transformEditor(item, update));
    transform.disabled = item.sceneItemLocked;
    const remove = button("Remover", () => {
      if (confirm("Remover “" + item.sourceName + "” desta cena?")) return update("RemoveSceneItem", {});
    });
    remove.classList.add("danger");
    actions.append(
      button(item.sceneItemEnabled ? "Ocultar" : "Mostrar", () =>
        update("SetSceneItemEnabled", { sceneItemEnabled: !item.sceneItemEnabled })),
      button(item.sceneItemLocked ? "Desbloquear" : "Bloquear", () =>
        update("SetSceneItemLocked", { sceneItemLocked: !item.sceneItemLocked })),
      transform, up, down, remove
    );
    if (item.inputKind) actions.prepend(button("Renomear", () => {
      openEditor("Renomear fonte", [{ name: "newInputName", label: "Nome", value: item.sourceName }], async data => {
        await request("SetInputName", { inputUuid: item.sourceUuid, ...data });
        await refreshItems();
      });
    }));
    row.append(title, actions);
    return row;
  }));
}

function transformEditor(item, update) {
  const labels = { positionX: "Posição X", positionY: "Posição Y", scaleX: "Escala X",
    scaleY: "Escala Y", rotation: "Rotação em graus" };
  if (item.sceneItemTransform.boundsType !== "OBS_BOUNDS_NONE") {
    labels.boundsWidth = "Largura da caixa";
    labels.boundsHeight = "Altura da caixa";
  }
  const fields = Object.entries(labels).map(([name, label]) =>
    ({ name, label, type: "number", value: item.sceneItemTransform[name] }));
  openEditor("Transformar " + item.sourceName, fields, values =>
    update("SetSceneItemTransform", { sceneItemTransform: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, Number(value)])) }));
}

const sources = [
  ["monitor_capture", "Captura de tela"], ["window_capture", "Captura de janela"],
  ["dshow_input", "Câmera"],
  ["wasapi_input_capture", "Entrada de áudio"], ["wasapi_output_capture", "Saída de áudio"],
  ["text_gdiplus", "Texto"]
];

async function addSource() {
  const sceneUuid = state.scene;
  const { inputKinds } = await request("GetInputKindList");
  const options = sources.flatMap(([kind, label]) => {
    const match = inputKinds.filter(id => id === kind || id.startsWith(kind + "_v")).sort().pop();
    return match ? [[match, label]] : [];
  });
  if (!options.length) throw new Error("Nenhum tipo de fonte compatível foi encontrado.");
  openEditor("Adicionar fonte", [{ name: "inputKind", label: "Tipo", options }], async ({ inputKind }) => {
    const fields = [{ name: "inputName", label: "Nome" }];
    const isText = inputKind.startsWith("text_gdiplus");
    if (isText) fields.push({ name: "content", label: "Texto", required: false });
    let property;
    let propertyIsNumeric = false;
    if (!isText) {
      const result = await request("GetWebSourceDevices", { inputKind });
      if (!result.devices?.length) throw new Error("O OBS não encontrou nenhuma janela ou dispositivo disponível.");
      property = result.property;
      propertyIsNumeric = result.propertyIsNumeric;
      fields.push({ name: "content", label: "Captura", options: result.devices.map(({ value, label }) => [value, label]) });
    }
    if (!online) return;
    openEditor(options.find(([kind]) => kind === inputKind)[1], fields, async ({ inputName, content }) => {
      const inputSettings = isText ? { text: content } :
        { [property]: propertyIsNumeric ? Number(content) : content };
      await request("CreateInput", { sceneUuid, inputName, inputKind, inputSettings, sceneItemEnabled: true });
      await refreshItems();
      await refreshMixer();
    });
  });
}

async function uploadMedia(files) {
  const sceneUuid = state.scene;
  if (!sceneUuid || !online) throw new Error("Conecte-se ao OBS e selecione uma cena antes de enviar mídia.");
  const media = Array.from(files);
  if (!media.length) return;
  let savedFolder = "";
  const maxBytes = 8 * 1024 * 1024;
  const inputKinds = (await request("GetInputKindList")).inputKinds;
  const existingInputs = new Set((await request("GetInputList")).inputs.map(input => input.inputName.toLocaleLowerCase()));
  const imageKind = inputKinds.filter(kind => kind === "image_source" || kind.startsWith("image_source_v")).sort().pop();
  const videoKind = inputKinds.filter(kind => kind === "ffmpeg_source" || kind.startsWith("ffmpeg_source_v")).sort().pop();
  for (let index = 0; index < media.length; index++) {
    const file = media[index];
    if (file.size > maxBytes) throw new Error(file.name + " excede o limite de 8 MB por arquivo.");
    const isImage = file.type.startsWith("image/");
    const isVideo = file.type.startsWith("video/");
    if (!isImage && !isVideo) throw new Error(file.name + " não é uma imagem ou vídeo compatível.");
    const kind = isImage ? imageKind : videoKind;
    if (!kind) throw new Error("O OBS não possui uma fonte compatível para " + (isImage ? "imagens" : "vídeos") + ".");
    el("uploadStatus").hidden = false;
    el("uploadStatus").textContent = "Enviando " + (index + 1) + " de " + media.length + ": " + file.name;
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
      reader.onerror = () => reject(new Error("Não foi possível ler " + file.name + "."));
      reader.readAsDataURL(file);
    });
    const { localFile } = await request("UploadWebMedia", { fileName: file.name, fileData: dataUrl });
    savedFolder = localFile.replace(/[\\/][^\\/]+$/, "");
    const baseName = file.name.replace(/\.[^.]+$/, "").slice(0, 100) || (isImage ? "Imagem" : "Vídeo");
    let inputName = baseName;
    for (let suffix = 2; existingInputs.has(inputName.toLocaleLowerCase()); suffix++)
      inputName = (baseName.slice(0, 94) + " (" + suffix + ")");
    const inputSettings = isImage ? { file: localFile } : {
      is_local_file: true, local_file: localFile, looping: false,
      restart_on_activate: false, close_when_inactive: false, clear_on_media_end: false
    };
    await request("CreateInput", { sceneUuid, inputName, inputKind: kind, inputSettings, sceneItemEnabled: true });
    existingInputs.add(inputName.toLocaleLowerCase());
  }
  await refreshItems();
  await refreshMixer();
  el("uploadStatus").textContent = (media.length === 1 ? "Mídia adicionada à cena e salva em: " :
    media.length + " arquivos adicionados à cena e salvos em: ") + savedFolder;
}

const monitorTypes = [
  ["OBS_MONITORING_TYPE_NONE", "Monitoramento desligado"],
  ["OBS_MONITORING_TYPE_MONITOR_ONLY", "Somente monitorar"],
  ["OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT", "Monitorar e enviar"]
];

async function refreshMixer() {
  const revision = ++mixerRevision;
  const { inputs } = await request("GetInputList");
  const observed = await Promise.all(inputs.filter(input => input.inputKindCaps & 2).map(async input => {
    const identity = { inputUuid: input.inputUuid };
    try {
      const volume = await request("GetInputVolume", identity);
      const [mute, monitor, gain] = await Promise.all([
        request("GetInputMute", identity),
        request("GetInputAudioMonitorType", identity).catch(() => ({})),
        request("GetWebInputGain", identity).catch(() => ({}))
      ]);
      return { input, ...volume, ...mute, ...monitor, gain };
    } catch {
      return null;
    }
  }));
  if (!online || revision !== mixerRevision) return;
  state.channels.clear();
  el("mixer").replaceChildren(...observed.filter(Boolean).map(drawChannel));
  if (!state.channels.size) el("mixer").textContent = "Nenhuma entrada de áudio disponível.";
}

function drawChannel(data) {
  const identity = { inputUuid: data.input.inputUuid };
  const row = document.createElement("div");
  row.className = "channel";
  const name = document.createElement("strong");
  name.textContent = data.input.inputName;
  const meter = document.createElement("meter");
  meter.min = -60;
  meter.max = 0;
  meter.value = -60;
  meter.setAttribute("aria-label", "Nível de " + data.input.inputName);
  const fader = document.createElement("input");
  fader.type = "range";
  fader.min = -100;
  fader.max = 26;
  fader.step = 0.1;
  fader.value = data.inputVolumeDb;
  fader.setAttribute("aria-label", "Volume de " + data.input.inputName);
  const value = document.createElement("output");
  const peakLabel = document.createElement("span");
  peakLabel.className = "peak";
  peakLabel.textContent = "Pico —";
  const showValue = () => { value.textContent = Number(fader.value).toFixed(1) + " dB"; };
  fader.addEventListener("input", showValue);
  fader.addEventListener("change", () => run(async () => {
    try {
      await request("SetInputVolume", { ...identity, inputVolumeDb: Number(fader.value) });
    } catch (error) {
      fader.value = channel.volume;
      showValue();
      throw error;
    }
  }));
  const mute = button(data.inputMuted ? "Ativar áudio" : "Silenciar", () =>
    request("SetInputMute", { ...identity, inputMuted: !channel.muted }));
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(mute, value);
  if (Number.isFinite(data.gain.gainDb)) {
    actions.append(button("Ganho", async () => {
      const gain = await request("GetWebInputGain", identity);
      const title = gain.enabled ? "Ganho do filtro OBS Web Gain" : "Ganho do filtro OBS Web Gain (desativado)";
      openEditor(title, [{ name: "gainDb", label: "Ganho em dB (−30 a 30)", type: "number", value: gain.gainDb }],
        values => request("SetWebInputGain", { ...identity, gainDb: Number(values.gainDb) }));
    }));
  }
  if (data.monitorType) {
    const select = document.createElement("select");
    select.setAttribute("aria-label", "Monitoramento de " + data.input.inputName);
    for (const [type, label] of monitorTypes) select.add(new Option(label, type));
    select.value = data.monitorType;
    select.addEventListener("change", () => run(async () => {
      try {
        await request("SetInputAudioMonitorType", { ...identity, monitorType: select.value });
      } catch (error) {
        select.value = channel.monitorType;
        throw error;
      }
    }));
    actions.append(select);
    data.select = select;
  }
  const channel = { meter, peakLabel, fader, mute, showValue, muted: data.inputMuted, volume: data.inputVolumeDb,
    monitorType: data.monitorType, select: data.select };
  state.channels.set(identity.inputUuid, channel);
  showValue();
  row.append(name, meter, peakLabel, fader, actions);
  return row;
}

function handleEvent(type, data = {}) {
  if (type === "CurrentSceneCollectionChanged") {
    run(refreshScenes);
    run(refreshMixer);
  }
  if (["CurrentProgramSceneChanged", "SceneListChanged", "SceneNameChanged"].includes(type))
    run(refreshScenes);
  if (type.startsWith("SceneItem") && (!data.sceneUuid || data.sceneUuid === state.scene))
    run(refreshItems);
  if (["InputCreated", "InputRemoved", "InputNameChanged"].includes(type)) {
    run(refreshMixer);
    run(refreshItems);
  }
  const channel = state.channels.get(data.inputUuid);
  if (channel && type === "InputMuteStateChanged") {
    channel.muted = data.inputMuted;
    channel.mute.textContent = data.inputMuted ? "Ativar áudio" : "Silenciar";
  }
  if (channel && type === "InputVolumeChanged") {
    channel.volume = data.inputVolumeDb;
    channel.fader.value = data.inputVolumeDb;
    channel.showValue();
  }
  if (channel && type === "InputAudioMonitorTypeChanged" && channel.select) {
    channel.monitorType = data.monitorType;
    channel.select.value = data.monitorType;
  }
  if (type === "InputVolumeMeters") {
    for (const item of data.inputs) {
      const target = state.channels.get(item.inputUuid);
      if (target) {
        const peak = Math.max(0.001, ...item.inputLevelsMul.map(level => level[1]));
        target.meter.value = 20 * Math.log10(peak);
        target.peakLabel.textContent = peak > 0.001 ? "Pico " + target.meter.value.toFixed(1) + " dB" : "Pico —";
      }
    }
  }
  if (type === "RecordStateChanged" || type === "StreamStateChanged") {
    run(async () => {
      const isRecord = type === "RecordStateChanged";
      state[isRecord ? "record" : "stream"] = await request(isRecord ? "GetRecordStatus" : "GetStreamStatus");
      drawOutputs();
    });
  }
}

function drawOutputs() {
  const { record, stream } = state;
  el("record").disabled = !online || typeof record.outputActive !== "boolean";
  el("stream").disabled = !online || typeof stream.outputActive !== "boolean";
  el("record").textContent = record.outputActive ? "Encerrar gravação" : "Iniciar gravação";
  el("stream").textContent = stream.outputActive ? "Encerrar transmissão" : "Iniciar transmissão";
  el("record").classList.toggle("danger", Boolean(record.outputActive));
  el("stream").classList.toggle("danger", Boolean(stream.outputActive));
  el("recordMetric").dataset.active = String(Boolean(record.outputActive));
  el("streamMetric").dataset.active = String(Boolean(stream.outputActive));
  if (online && typeof record.outputActive === "boolean")
    el("recordMetric").textContent = record.outputPaused ? "Pausada" : record.outputActive ? "Gravando" : "Inativa";
  if (online && typeof stream.outputActive === "boolean")
    el("streamMetric").textContent = stream.outputReconnecting ? "Reconectando" : stream.outputActive ? "Ao vivo" : "Inativa";
  el("pause").disabled = !online || !record.outputActive || record.outputCanPause === false;
  el("pause").title = record.outputCanPause === false ?
    "A saída atual não permite pausa. Configure um codificador de gravação separado no OBS." : "";
  el("pause").textContent = record.outputPaused ? "Retomar" : "Pausar";
  el("recordInfo").textContent = record.outputActive ?
    (record.outputPaused ? "Pausada · " : "Gravando · ") + record.outputTimecode +
      (record.outputPath ? " · " + record.outputPath : "") :
    (record.outputPath ? "Último vídeo salvo em: " + record.outputPath : "Gravação inativa");
  el("streamInfo").textContent = stream.outputActive ?
    (stream.outputReconnecting ? "Reconectando · " : "Ao vivo · ") + stream.outputTimecode + " · " + (streamSample?.bitrate ?? "—") +
    " kb/s · " + stream.outputSkippedFrames + " quadros perdidos" : "Transmissão inativa";
}

async function pollStats(ws) {
  try {
    const [stats, record, stream] = await Promise.all([
      request("GetStats"), request("GetRecordStatus"), request("GetStreamStatus")
    ]);
    if (ws !== socket) return;
    const now = performance.now();
    if (stream.outputActive) {
      const bitrate = streamSample && stream.outputBytes >= streamSample.bytes ?
        Math.round((stream.outputBytes - streamSample.bytes) * 8 / (now - streamSample.now)) : undefined;
      streamSample = { now, bytes: stream.outputBytes, bitrate };
    } else streamSample = null;
    state.record = record;
    state.stream = stream;
    el("cpuMetric").textContent = stats.cpuUsage.toFixed(1) + "%";
    el("memoryMetric").textContent = stats.memoryUsage.toFixed(0) + " MB";
    el("fpsMetric").textContent = stats.activeFps.toFixed(1);
    el("bitrateMetric").textContent = streamSample?.bitrate == null ? "—" : streamSample.bitrate + " kb/s";
    el("previewFps").textContent = stats.activeFps.toFixed(1) + " FPS · " + stats.renderSkippedFrames + " quadros perdidos";
    drawOutputs();
  } catch (error) {
    if (ws === socket) report(error);
  } finally {
    if (ws === socket) statsTimer = setTimeout(() => pollStats(ws), 1000);
  }
}

async function pollPreview(ws) {
  try {
    if (!document.hidden) {
      const { imageData } = await request("GetSourceScreenshot", {
        sourceUuid: state.scene,
        imageFormat: "jpg",
        imageWidth: Number(el("quality").value),
        imageCompressionQuality: 65
      });
      if (ws !== socket) return;
      previewLastAt = performance.now();
      el("frame").src = imageData;
      el("frame").hidden = false;
      el("previewStatus").hidden = true;
    }
  } catch {
    if (ws !== socket || performance.now() - previewLastAt < 1000) return;
    el("frame").hidden = true;
    el("previewStatus").hidden = false;
    el("previewStatus").textContent = "Aguardando quadro do OBS…";
  } finally {
    if (ws === socket) previewTimer = setTimeout(() => pollPreview(ws), document.hidden ? 600 : 140);
  }
}

el("login").addEventListener("submit", event => {
  event.preventDefault();
  password = el("password").value;
  el("password").value = "";
  run(connect);
});
el("disconnect").onclick = () => {
  password = undefined;
  stopConnection();
  setStatus("Desconectado");
};
el("cancel").onclick = () => el("editor").close();
el("newScene").onclick = () => openEditor("Nova cena", [{ name: "sceneName", label: "Nome" }], async data => {
  await request("CreateScene", data);
  await refreshScenes();
});
for (const [id, type, title] of [
  ["renameScene", "SetSceneName", "Renomear cena"], ["copyScene", "DuplicateWebScene", "Duplicar cena"]
]) {
  el(id).onclick = () => {
    const scene = activeScene();
    if (!scene) return;
    openEditor(title, [{ name: "newSceneName", label: "Nome",
      value: id === "copyScene" ? scene.sceneName + " (cópia)" : scene.sceneName }], async data => {
      await request(type, { sceneUuid: scene.sceneUuid, ...data });
      await refreshScenes();
    });
  };
}
el("removeScene").onclick = () => run(async () => {
  const scene = activeScene();
  if (scene && confirm("Excluir a cena “" + scene.sceneName + "”?")) {
    await request("RemoveScene", { sceneUuid: scene.sceneUuid });
    await refreshScenes();
  }
});
el("newSource").onclick = () => run(addSource);
el("uploadMedia").onclick = () => el("mediaFiles").click();
function selectMediaFiles(files) {
  if (!files?.length) return;
  const mediaFiles = Array.from(files, file => {
    if (/\.[a-z0-9]{2,5}$/i.test(file.name)) return file;
    const extension = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
      "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" }[file.type];
    return extension ? new File([file], "arquivo-colado." + extension, { type: file.type }) : file;
  });
  run(async () => {
    el("uploadStatus").hidden = false;
    el("uploadStatus").textContent = "Preparando arquivos…";
    try {
      await uploadMedia(mediaFiles);
    } catch (error) {
      el("uploadStatus").textContent = "O envio falhou. Confira a mensagem de erro.";
      throw error;
    }
  });
}
el("mediaFiles").addEventListener("change", event => {
  selectMediaFiles(event.currentTarget.files);
  event.currentTarget.value = "";
});
const mediaDropzone = el("mediaDropzone");
mediaDropzone.addEventListener("click", () => el("mediaFiles").click());
mediaDropzone.addEventListener("keydown", event => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    el("mediaFiles").click();
  }
});
mediaDropzone.addEventListener("dragover", event => {
  event.preventDefault();
  mediaDropzone.dataset.dragover = "true";
});
mediaDropzone.addEventListener("dragleave", () => { delete mediaDropzone.dataset.dragover; });
mediaDropzone.addEventListener("drop", event => {
  event.preventDefault();
  delete mediaDropzone.dataset.dragover;
  selectMediaFiles(event.dataTransfer.files);
});
document.addEventListener("paste", event => {
  const files = Array.from(event.clipboardData?.files || []);
  if (!files.length) files.push(...Array.from(event.clipboardData?.items || [])
    .filter(item => item.kind === "file").map(item => item.getAsFile()).filter(Boolean));
  if (!files.length) return;
  event.preventDefault();
  selectMediaFiles(files);
});
for (const [id, offset] of [["sceneUp", -1], ["sceneDown", 1]]) {
  el(id).onclick = () => run(async () => {
    await request("MoveWebScene", { sceneUuid: state.scene, offset });
    await refreshScenes();
  });
}
el("aspect").onchange = () => { el("viewport").dataset.aspect = el("aspect").value; };
el("aspect").onchange();
el("expand").onclick = () => run(() => el("viewport").requestFullscreen());
el("record").onclick = () => run(() => request(state.record.outputActive ? "StopRecord" : "StartRecord"));
el("pause").onclick = () => run(async () => {
  if (!state.record.outputActive || state.record.outputCanPause === false) return;
  const expectedPaused = !state.record.outputPaused;
  el("pause").disabled = true;
  await request("ToggleRecordPause");
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    state.record = await request("GetRecordStatus");
    drawOutputs();
    if (state.record.outputPaused === expectedPaused || !state.record.outputActive) break;
  }
  if (state.record.outputActive && state.record.outputPaused !== expectedPaused)
    throw new Error("O OBS não confirmou a pausa. Verifique o codificador de gravação nas configurações de Saída.");
});
el("stream").onclick = () => run(() => request(state.stream.outputActive ? "StopStream" : "StartStream"));

function markNavigation() {
  const fragment = location.hash === "#password" ? "#settings" : location.hash || "#dashboard";
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === fragment) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}
window.addEventListener("hashchange", markNavigation);
markNavigation();
if (hostedOnPages) {
  el("status").textContent = "Interface no GitHub Pages · OBS desconectado";
  el("connectionTarget").hidden = false;
  el("previewStatus").textContent = "Aguardando conexão local com o OBS. O GitHub Pages hospeda somente esta interface.";
}
