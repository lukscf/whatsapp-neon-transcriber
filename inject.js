// Roda no contexto da página (MAIN world). Quando o content script liga a flag
// data-wt-capture, o próximo play() de áudio é interceptado: o áudio toca mudo,
// é pausado na hora e os bytes (já decifrados pelo WhatsApp) vão pro content script.
//
// Regra principal: o áudio que VOCÊ manda tocar vale mais que a transcrição.
// - Clique de verdade (isTrusted) no play de um balão abre uma janela de escuta: a captura
//   pendente é cancelada (o content script tenta de novo depois) e todo play() de áudio
//   nessa janela toca com som, inclusive o play() que o WhatsApp dá quando termina de
//   baixar o áudio (antes ele caía na proteção e saía mudo e pausado).
// - Enquanto você escuta (e um pouco depois, pro WhatsApp emendar o próximo áudio), o
//   content script não captura nada: ele lê data-wt-hold-until e data-wt-playing.
// - O play que você deu serve para a transcrição: se o content script marcou data-wt-tap,
//   os bytes desse áudio vão pra ele sem silenciar nada.
//
// Proteção contra áudio tocando sozinho ao abrir uma conversa (continua valendo):
// - O clique que abre a conversa não conta (fica fora dos balões), nem o clique automático
//   da transcrição (não é isTrusted).
// - O WhatsApp às vezes chama play() mais de uma vez para o mesmo áudio (aquecimento, áudio
//   ainda baixando). Por isso, durante a captura e alguns segundos depois dela, qualquer play()
//   de áudio sem gesto do usuário também toca mudo e é pausado na hora.
(() => {
  const root = document.documentElement;
  const origPlay = HTMLMediaElement.prototype.play;
  const GUARD_MS = 4000;    // proteção depois de uma captura
  const LISTEN_MS = 20000;  // prazo pro WhatsApp baixar o áudio que você mandou tocar
  const GRACE_MS = 2500;    // depois de pausar/terminar: o WhatsApp emenda o próximo áudio
  let guardUntil = 0;
  let listenUntil = 0;

  // botões de play (não de pausa): só eles abrem a janela de escuta
  const PLAY_UI = [
    '[data-icon="audio-play"]', '[data-icon="ptt-play"]', '[data-icon="ptt-status-play"]',
    'button[aria-label="Reproduzir mensagem de voz"]', 'button[aria-label="Play voice message"]',
    'button[aria-label^="Reproduzir" i][aria-label*="voz" i]', 'button[aria-label^="Play" i][aria-label*="voice" i]'
  ].join(",");
  const AUDIO_UI = PLAY_UI + ',[data-icon="audio-pause"],[data-icon="ptt-pause"]';

  // ----- captura muda -----
  // silenced: elemento -> { muted original, quantas capturas mudas em andamento }
  const silenced = new Map();
  const userPlayedAt = new WeakMap();

  function unsilence(el) {
    const s = silenced.get(el);
    if (s) { el.muted = s.muted; silenced.delete(el); }
  }

  // ----- estado de escuta, lido pelo content script -----
  const playing = new Set();
  let holdUntil = 0;
  function publish() {
    root.dataset.wtPlaying = playing.size ? "1" : "";
    root.dataset.wtHoldUntil = String(Math.max(holdUntil, listenUntil));
  }
  const watched = new WeakSet();
  function watch(el) {
    if (watched.has(el)) return;
    watched.add(el);
    el.addEventListener("playing", () => {
      if (silenced.has(el)) return; // captura tocando muda: não é escuta
      playing.add(el);
      listenUntil = 0; // o áudio pedido começou: daqui pra frente vale o "tocando"
      delete root.dataset.wtTap; // pedido de bytes que não foi usado não vale pro próximo áudio
      publish();
    });
    const stop = () => {
      if (!playing.delete(el)) return;
      holdUntil = Date.now() + GRACE_MS;
      publish();
    };
    el.addEventListener("pause", stop);
    el.addEventListener("ended", stop);
    el.addEventListener("emptied", stop);
  }

  // último clique/tecla de verdade do usuário num balão de áudio da conversa
  let lastUserAudioAction = 0;
  const onUserAction = (e) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    if (e.target.closest(".wt-box")) return; // botões da própria extensão ("Transcrever", "ver tudo")
    const msg = e.target.closest("#main [data-id]");
    if (!(e.target.closest(AUDIO_UI) || (msg && msg.querySelector(AUDIO_UI)))) return;
    lastUserAudioAction = Date.now();
    // apertou play (não pausa): abre a janela de escuta e cancela a captura em andamento
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    if (!(e.target.closest(PLAY_UI) || (msg && msg.querySelector(PLAY_UI)))) return;
    listenUntil = Date.now() + LISTEN_MS;
    guardUntil = 0;
    const id = root.dataset.wtCapture;
    if (id) {
      delete root.dataset.wtCapture;
      window.postMessage({ __wt: "abort", id }, "*");
    }
    publish();
  };
  document.addEventListener("pointerdown", onUserAction, true);
  document.addEventListener("click", onUserAction, true);
  document.addEventListener("keydown", onUserAction, true);
  const userGesture = () => Date.now() - lastUserAudioAction < 1500;

  // toca mudo e pausa assim que o play() resolve (mantém os eventos que o WhatsApp espera)
  function silentPlay(el, args) {
    const s = silenced.get(el) || { muted: el.muted, n: 0 };
    s.n++;
    silenced.set(el, s);
    el.muted = true;
    const started = Date.now();
    const p = origPlay.apply(el, args);
    Promise.resolve(p)
      .then(() => {
        // você mandou tocar este mesmo áudio enquanto a captura rodava: não pausa
        if ((userPlayedAt.get(el) || 0) >= started) return;
        el.pause(); el.currentTime = 0;
      })
      .catch(() => {})
      .finally(() => {
        // só a última captura devolve o som (antes, duas capturas seguidas deixavam o áudio mudo)
        if (silenced.get(el) === s && --s.n <= 0) unsilence(el);
      });
    return p;
  }

  // o áudio que você mandou tocar: com som, e serve pra transcrição se o content script pediu
  function userPlay(el, args, src) {
    userPlayedAt.set(el, Date.now());
    unsilence(el);
    watch(el);
    guardUntil = 0;
    const tap = root.dataset.wtTap;
    if (tap && src && /^blob:/.test(src)) {
      delete root.dataset.wtTap;
      fetch(src).then((r) => r.blob())
        .then((b) => b.arrayBuffer().then((buf) =>
          window.postMessage({ __wt: "tap", id: tap, mime: b.type || "audio/ogg", buf }, "*", [buf])))
        .catch(() => {});
    }
    return origPlay.apply(el, args);
  }

  HTMLMediaElement.prototype.play = function (...args) {
    if (this.tagName !== "AUDIO") return origPlay.apply(this, args);
    const id = root.dataset.wtCapture;
    const src = this.currentSrc || this.src;
    // clique de verdade do usuário, ou o WhatsApp terminando de baixar o áudio que ele pediu
    if (userGesture() || (!id && Date.now() < listenUntil)) return userPlay(this, args, src);
    // Na primeira interação da página o WhatsApp dá play() em elementos de mídia sem
    // fonte (para destravar o áudio do navegador). Esses passam direto. Áudios de voz
    // vêm de blob:; data: e outras fontes não são capturados.
    if (id && src && /^blob:/.test(src)) {
      delete root.dataset.wtCapture;
      guardUntil = Date.now() + GUARD_MS;
      fetch(src).then((r) => r.blob())
        .then((b) => b.arrayBuffer().then((buf) =>
          window.postMessage({ __wt: "audio", id, mime: b.type || "audio/ogg", buf }, "*", [buf])))
        .catch((e) => window.postMessage({ __wt: "error", id, msg: String(e && e.message || e) }, "*"))
        .finally(() => { guardUntil = Date.now() + GUARD_MS; });
      return silentPlay(this, args);
    }
    // segundo play() do mesmo áudio (ou de outro) logo depois de uma captura, sem gesto: mudo
    if (src && (id || Date.now() < guardUntil)) return silentPlay(this, args);
    // o WhatsApp emendando o próximo áudio depois do que você ouviu: conta como escuta
    if (src) watch(this);
    return origPlay.apply(this, args);
  };
})();

// ---------- tema: troca verdes por roxo ----------
// Roda aqui (contexto da página) porque o content script não enxerga todas as
// folhas de estilo do WhatsApp. Só age com o tema ligado (html.wt-neon).
setInterval(() => { if (document.documentElement.classList.contains("wt-neon")) recolor(); }, 700);

// O WhatsApp define dezenas de variáveis de cor com nomes gerados (mudam a cada
// versão). Em vez de listar na mão, lemos as folhas de estilo e recriamos as
// verdes em roxo e os cinzas escuros com um toque de roxo, mantendo o brilho.
// O WhatsApp injeta regras novas nas MESMAS folhas ao longo do uso (stylex),
// então o gatilho é o total de regras, não o número de folhas.
let recolorSig = -1;
function recolor() {
  let sig = 0;
  for (const sh of document.styleSheets) {
    try { sig += sh.cssRules.length; } catch {}
  }
  const hue = +(document.documentElement.dataset.wtHue || 282);
  const neutral = !!document.documentElement.dataset.wtNeutral; // tema Bullet: cinzas sem matiz
  sig = sig + "|" + hue + "|" + neutral; // trocar a cor do tema também refaz
  if (sig === recolorSig) return;
  recolorSig = sig;
  // 1) todos os nomes de variável, inclusive dentro de @media
  const names = new Set();
  const walk = (list) => {
    for (const r of list) {
      if (r.cssRules && !r.style) walk(r.cssRules);
      else if (r.style) for (const p of r.style) if (p.startsWith("--") && !p.startsWith("--wt-")) names.add(p);
    }
  };
  for (const sh of document.styleSheets) {
    if (sh.ownerNode && sh.ownerNode.id === "wt-recolor") continue;
    try { walk(sh.cssRules); } catch {}
  }

  // 2) o valor que está valendo de fato (o mesmo nome é definido por vários
  //    temas), lido sem a nossa troca aplicada
  let st = document.getElementById("wt-recolor");
  if (!st) {
    st = document.createElement("style");
    st.id = "wt-recolor";
    (document.head || document.documentElement).appendChild(st);
  }
  st.textContent = "";
  const cs = getComputedStyle(document.body || document.documentElement);

  const lines = [];
  for (const p of names) {
    const c = parseColor(cs.getPropertyValue(p));
    if (!c) continue;
    const { h, s, l } = toHsl(c);
    let out = null;
    if (s > 0.2 && h >= 75 && h <= 185) out = fromHsl(hue, Math.min(1, s * 1.05), l, c.a);          // verdes/teal
    else if (s < 0.12 && l < 0.22) out = fromHsl(hue, neutral ? 0 : 0.42, Math.max(l, neutral ? 0.027 : 0.03), c.a);                 // cinzas escuros
    if (out) lines.push(`${p}:${out} !important;`);
  }
  // html e body: o WhatsApp redefine as variáveis no body (tema escuro)
  st.textContent = `html.wt-neon, html.wt-neon body{${lines.join("")}}`;
}

function parseColor(v) {
  v = (v || "").trim();
  let m = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (m) {
    let x = m[1];
    if (x.length === 3) x = x.split("").map((ch) => ch + ch).join("");
    return { r: parseInt(x.slice(0, 2), 16), g: parseInt(x.slice(2, 4), 16), b: parseInt(x.slice(4, 6), 16), a: null };
  }
  m = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i);
  return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] ?? null } : null;
}

function toHsl({ r, g, b }) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

function fromHsl(h, s, l, a) {
  const k = (n) => (n + h / 30) % 12, q = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - q * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  const [r, g, b] = [f(0), f(8), f(4)];
  return a !== null ? `rgba(${r}, ${g}, ${b}, ${a})` : "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

