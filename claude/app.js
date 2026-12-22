// Claude GW (pedido do João, 2026-12-16): chat direto com a cópia do Claude
// Code que roda na VM. Visual de chat comum, com fundo lembrando o Assistente
// GW. O acesso é por link pessoal (?k=...), guardado no aparelho; todas as
// leituras e escritas passam pela Function claudeChatApi (a coleção do chat é
// bloqueada nas regras do Firestore). Documentos e imagens gerados pelo
// Claude chegam aqui como link e também pelo WhatsApp.
const firebaseConfig = {
  apiKey: "AIzaSyBaqROPsywPgtKjQU7cs1ke1WaqDFhWwn0",
  authDomain: "sistema-gw-36566.firebaseapp.com",
  projectId: "sistema-gw-36566",
  storageBucket: "sistema-gw-36566.firebasestorage.app",
  messagingSenderId: "472820177992",
  appId: "1:472820177992:web:2e1b98c9f6ac3a823d0c7d"
};
const VERSAO = "1.2";
document.getElementById("versao-app").textContent = "v" + VERSAO;

firebase.initializeApp(firebaseConfig);
const api = firebase.functions().httpsCallable("claudeChatApi");

// Chave do link pessoal: vem na URL (?k=) e fica guardada no aparelho.
// Ela continua na barra e vai no start_url do manifest (achado real,
// 2026-12-22: tirando o ?k= da barra, "Adicionar à tela inicial" criava o
// ícone sem a chave e, no iPhone, o app instalado não enxerga o
// armazenamento do Safari — abria "sem acesso").
const params = new URLSearchParams(location.search);
if (params.get("k")) localStorage.setItem("claude_gw_chave", params.get("k"));
const CHAVE = localStorage.getItem("claude_gw_chave");
if (CHAVE) {
  if (params.get("k") !== CHAVE) history.replaceState(null, "", location.pathname + "?k=" + encodeURIComponent(CHAVE));
  const base = location.origin + location.pathname.replace(/[^/]*$/, "");
  const man = {
    name: "Claude GW", short_name: "Claude GW",
    start_url: base + "?k=" + encodeURIComponent(CHAVE), scope: base,
    display: "standalone", background_color: "#1a3322", theme_color: "#1a3322"
  };
  // Sem manifest fixo no HTML: o iPhone usava o start_url dele (sem a
  // chave) ao instalar. Sem manifest, ele instala com o endereço atual.
  if (!/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    const link = document.createElement("link");
    link.rel = "manifest";
    link.href = "data:application/manifest+json," + encodeURIComponent(JSON.stringify(man));
    document.head.appendChild(link);
  }
}

const elChat = document.getElementById("chat");
const elTexto = document.getElementById("texto");
const elSub = document.getElementById("sub");
let msgs = [];
let assinatura = "";
let timer = null;
let enviando = false;

function esc(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
// Markdown simples: blocos de código, código inline, negrito, títulos, listas e links.
function md(s) {
  const blocos = [];
  let t = String(s || "").replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, c) => { blocos.push(c); return `\u0000${blocos.length - 1}\u0000`; });
  t = esc(t)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/^#{1,6} (.+)$/gm, "<b class='h'>$1</b>")
    .replace(/^\s*[-*] (.+)$/gm, "• $1")
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/\n/g, "<br>");
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<pre>${esc(blocos[+i])}</pre>`);
}
function hora(ms) {
  return ms ? new Date(ms).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" }) : "";
}
function iconeArq(nome) {
  const e = (nome.split(".").pop() || "").toLowerCase();
  return { pdf: "📕", docx: "📘", doc: "📘", xlsx: "📗", xls: "📗", csv: "📗", png: "🖼️", jpg: "🖼️", jpeg: "🖼️", pptx: "📙" }[e] || "📎";
}

function render() {
  const pertoDoFim = elChat.scrollHeight - elChat.scrollTop - elChat.clientHeight < 120;
  let html = "";
  if (!msgs.length) {
    html = `<div class="vazio"><div class="robo">🤖</div><p>Olá! Sou o Claude da GW, rodando no nosso servidor.<br>Peça análises, relatórios, documentos e imagens — os arquivos também chegam no seu WhatsApp.</p></div>`;
  }
  for (const m of msgs) {
    if (m.tipo === "reset") { html += `<div class="divisor"><span>Nova conversa · ${hora(m.criadoEm)}</span></div>`; continue; }
    const arqs = (m.arquivos || []).map(a =>
      `<a class="arq" href="${esc(a.url)}" target="_blank" rel="noopener">${iconeArq(a.nome)} ${esc(a.nome)}${a.whatsapp ? ' <small>· enviado no WhatsApp</small>' : ""}</a>`).join("");
    const st = m.papel === "user" && m.status !== "ok" ? (m.status === "erro" ? " ⚠️" : " 🕓") : "";
    html += `<div class="msg ${m.papel === "user" ? "eu" : "ele"}${m.status === "erro" ? " erro" : ""}">
      <div class="balao">${md(m.texto)}${arqs}<span class="hora">${hora(m.criadoEm)}${st}</span></div></div>`;
  }
  const ocupado = msgs.some(m => m.papel === "user" && (m.status === "pendente" || m.status === "processando"));
  if (ocupado) {
    const proc = msgs.some(m => m.status === "processando");
    html += `<div class="msg ele"><div class="balao digitando">${proc ? "pensando" : "na fila"}<i></i><i></i><i></i></div></div>`;
  }
  elChat.innerHTML = html;
  if (pertoDoFim || enviando) elChat.scrollTop = elChat.scrollHeight;
  return ocupado;
}

async function carregar() {
  clearTimeout(timer);
  let ocupado = false;
  try {
    const r = await api({ chave: CHAVE, acao: "listar" });
    const nova = JSON.stringify(r.data.msgs.map(m => [m.id, m.status]));
    elSub.textContent = `conversa de ${r.data.nome}`;
    msgs = r.data.msgs;
    if (nova !== assinatura) { assinatura = nova; ocupado = render(); enviando = false; }
    else ocupado = msgs.some(m => m.papel === "user" && (m.status === "pendente" || m.status === "processando"));
  } catch (e) {
    if (e.code === "functions/permission-denied") { bloquear(); return; }
    elSub.textContent = "sem conexão — tentando de novo…";
  }
  // Enquanto espera resposta, confere a cada 3 s; parado, a cada 20 s.
  timer = setTimeout(carregar, document.hidden ? 60000 : (ocupado ? 3000 : 20000));
}

async function enviar(acao, texto) {
  enviando = true;
  const temp = { id: "tmp" + Date.now(), papel: "user", texto: acao === "nova" ? "🆕 Nova conversa" : texto, tipo: acao === "nova" ? "reset" : null, status: "pendente", arquivos: [], criadoEm: Date.now() };
  msgs.push(temp); render();
  try { await api({ chave: CHAVE, acao, texto }); }
  catch (e) { temp.status = "erro"; temp.texto += "\n\n(não foi enviada: " + (e.message || "erro") + ")"; render(); }
  carregar();
}

function bloquear() {
  document.getElementById("bloqueio").style.display = "flex";
  elSub.textContent = "sem acesso";
}
// App instalado sem a chave: colar o link (ou só a chave) uma vez aqui
// guarda no armazenamento do próprio app.
document.getElementById("btn-colar").addEventListener("click", () => {
  const t = document.getElementById("colar-link").value.trim();
  const m = t.match(/[?&]k=([A-Za-z0-9_-]+)/) || t.match(/^([A-Za-z0-9_-]{16,})$/);
  if (!m) { alert("Link inválido. Cole o link pessoal completo."); return; }
  localStorage.setItem("claude_gw_chave", m[1]);
  location.replace(location.pathname + "?k=" + encodeURIComponent(m[1]));
});

document.getElementById("form").addEventListener("submit", e => {
  e.preventDefault();
  const t = elTexto.value.trim();
  if (!t) return;
  elTexto.value = ""; ajustar();
  enviar("enviar", t);
});
// Enter envia no computador; no celular, Enter quebra linha (botão envia).
elTexto.addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey && !/Mobi|Android|iPhone/i.test(navigator.userAgent)) {
    e.preventDefault(); document.getElementById("form").requestSubmit();
  }
});
function ajustar() { elTexto.style.height = "auto"; elTexto.style.height = Math.min(elTexto.scrollHeight, 160) + "px"; }
elTexto.addEventListener("input", ajustar);
document.getElementById("btn-nova").addEventListener("click", () => {
  if (confirm("Começar uma conversa nova? O Claude esquece o assunto atual (o histórico continua aqui na tela).")) enviar("nova", "");
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && CHAVE) carregar(); });

if (!CHAVE) bloquear(); else carregar();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
