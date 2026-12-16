// App Contratos (pedido do João, 2026-12-16 — pendência do Desenvolvimento):
// reúne as ideias e cláusulas para os PRÓXIMOS contratos com construtoras.
// Coleção "contratosIdeias": { texto, categoria, status, criadoEm, atualizadoEm }.
// status: ideia → aprovada → incluida (já entrou num contrato).
const firebaseConfig = {
  apiKey: "AIzaSyBaqROPsywPgtKjQU7cs1ke1WaqDFhWwn0",
  authDomain: "sistema-gw-36566.firebaseapp.com",
  projectId: "sistema-gw-36566",
  storageBucket: "sistema-gw-36566.firebasestorage.app",
  messagingSenderId: "472820177992",
  appId: "1:472820177992:web:2e1b98c9f6ac3a823d0c7d"
};

const VERSAO = "1.0";
document.getElementById("versao-app").textContent = "v" + VERSAO;

firebase.initializeApp(firebaseConfig);
const db  = firebase.firestore();
const col = db.collection("contratosIdeias");

const CATEGORIAS = ["Preço e reajuste", "Condições de execução", "Cobranças extras", "Pagamento e medição", "Outros"];
const STATUS = {
  ideia:    { rot: "Ideia",               prox: "aprovada", acao: "Aprovar" },
  aprovada: { rot: "Aprovada",            prox: "incluida", acao: "Incluída no contrato" },
  incluida: { rot: "Incluída em contrato", prox: "ideia",   acao: "Voltar p/ ideia" }
};

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function fmtData(ts) {
  if (!ts || !ts.toDate) return "";
  return ts.toDate().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

document.getElementById("f-cat").innerHTML = CATEGORIAS.map(c => `<option>${c}</option>`).join("");
document.getElementById("f-status").innerHTML = Object.entries(STATUS).map(([k, v]) => `<option value="${k}">${v.rot}</option>`).join("");

let docsCache = {};
let editandoId = null;
let filtro = "todas";

function renderAbas() {
  const docs = Object.values(docsCache);
  const n = s => docs.filter(p => (p.status || "ideia") === s).length;
  const abas = [["todas", `Todas (${docs.length})`], ...Object.entries(STATUS).map(([k, v]) => [k, `${v.rot} (${n(k)})`])];
  document.getElementById("abas").innerHTML = abas.map(([k, r]) =>
    `<button class="aba${filtro === k ? " ativa" : ""}" onclick="filtrar('${k}')">${r}</button>`).join("");
}
function filtrar(k) { filtro = k; render(); }

function cardHtml(id, p) {
  const st = STATUS[p.status] ? p.status : "ideia";
  return `
    <div class="card st-${st}">
      <div><span class="tag tag-${st}">${STATUS[st].rot}</span><span class="tag tag-cat">${escHtml(p.categoria || "Outros")}</span></div>
      <div class="card-texto" style="margin-top:8px">${escHtml(p.texto)}</div>
      <div class="card-meta"><span>Criada em ${fmtData(p.criadoEm)}</span></div>
      <div class="card-acoes">
        <button class="btn-status" onclick="avancar('${id}')">${STATUS[st].acao}</button>
        <button class="btn-edit" onclick="editar('${id}')" title="Editar">✏</button>
        <button class="btn-del" onclick="excluir('${id}')" title="Excluir">✕</button>
      </div>
    </div>`;
}

function render() {
  renderAbas();
  const ids = Object.keys(docsCache).filter(id => filtro === "todas" || (docsCache[id].status || "ideia") === filtro);
  const lista = document.getElementById("lista");
  if (!ids.length) { lista.innerHTML = '<p class="empty">Nada aqui ainda. Toque em + para registrar uma ideia.</p>'; return; }
  // Agrupa por categoria, na ordem fixa
  const cats = [...CATEGORIAS, ...new Set(ids.map(id => docsCache[id].categoria).filter(c => c && !CATEGORIAS.includes(c)))];
  lista.innerHTML = cats.map(c => {
    const doCat = ids.filter(id => (docsCache[id].categoria || "Outros") === c);
    return doCat.length ? `<div class="secao-titulo">${escHtml(c)}</div>` + doCat.map(id => cardHtml(id, docsCache[id])).join("") : "";
  }).join("");
}

col.orderBy("criadoEm", "asc").onSnapshot(snap => {
  docsCache = {};
  snap.docs.forEach(d => { docsCache[d.id] = d.data(); });
  render();
}, err => {
  console.error(err);
  document.getElementById("lista").innerHTML = '<p class="empty">Erro ao conectar. Verifique sua internet.</p>';
});

document.getElementById("form").addEventListener("submit", async function(e) {
  e.preventDefault();
  const texto = document.getElementById("f-texto").value.trim();
  if (!texto) { alert("Descreva a ideia."); return; }
  const dados = {
    texto,
    categoria: document.getElementById("f-cat").value,
    status: document.getElementById("f-status").value,
    atualizadoEm: firebase.firestore.FieldValue.serverTimestamp()
  };
  const btn = document.getElementById("btn-add");
  btn.disabled = true;
  try {
    if (editandoId) await col.doc(editandoId).update(dados);
    else await col.add({ ...dados, criadoEm: firebase.firestore.FieldValue.serverTimestamp() });
    toggleForm();
  } catch (err) {
    console.error(err);
    alert("Erro ao salvar: " + (err.message || err));
  } finally {
    btn.disabled = false;
  }
});

function avancar(id) {
  const p = docsCache[id];
  if (!p) return;
  const st = STATUS[p.status] ? p.status : "ideia";
  col.doc(id).update({ status: STATUS[st].prox, atualizadoEm: firebase.firestore.FieldValue.serverTimestamp() });
}

function excluir(id) {
  const p = docsCache[id];
  if (!p) return;
  const senha = prompt("EXCLUIR IDEIA?\n\n" + p.texto + "\n\nDigite a senha:");
  if (senha === null) return;
  if (senha !== "6535") { alert("Senha incorreta."); return; }
  col.doc(id).delete();
}

function editar(id) {
  const p = docsCache[id];
  if (!p) return;
  editandoId = id;
  document.getElementById("f-texto").value = p.texto || "";
  document.getElementById("f-cat").value = p.categoria || "Outros";
  document.getElementById("f-status").value = STATUS[p.status] ? p.status : "ideia";
  document.getElementById("form-titulo").textContent = "Editar ideia";
  document.getElementById("btn-add").textContent = "Salvar";
  document.getElementById("form").style.display = "block";
  document.getElementById("fab").classList.add("open");
  document.getElementById("f-texto").focus();
}

function toggleForm() {
  const form = document.getElementById("form");
  const fab  = document.getElementById("fab");
  const open = form.style.display === "none" || form.style.display === "";
  form.style.display = open ? "block" : "none";
  fab.classList.toggle("open", open);
  if (open) {
    document.getElementById("f-texto").focus();
  } else {
    form.reset();
    editandoId = null;
    document.getElementById("form-titulo").textContent = "Nova ideia para o próximo contrato";
    document.getElementById("btn-add").textContent = "+ Adicionar";
  }
}

// Imprime a lista (aprovadas e ideias) para levar à negociação — iframe
// escondido, mesmo padrão do Rel. Ponto (window.open trava no app instalado).
function imprimir() {
  const ordem = ["aprovada", "ideia", "incluida"];
  const linhas = ordem.map(st => {
    const itens = Object.values(docsCache).filter(p => (STATUS[p.status] ? p.status : "ideia") === st);
    if (!itens.length) return "";
    return `<h3>${STATUS[st].rot}</h3><ol>${itens.map(p => `<li><b>${escHtml(p.categoria || "Outros")}:</b> ${escHtml(p.texto)}</li>`).join("")}</ol>`;
  }).join("");
  const ifr = document.createElement("iframe");
  ifr.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(ifr);
  const doc = ifr.contentDocument;
  doc.open();
  doc.write(`<html><head><meta charset="utf-8"><title>Ideias para o próximo contrato</title><style>body{font-family:Arial,sans-serif;padding:24px;max-width:720px}h2{color:#1a3322}h3{color:#1a3322;margin-top:18px}li{margin:6px 0;line-height:1.4}</style></head><body><h2>GW Revestimentos — Ideias para o próximo contrato</h2><p style="color:#666">${new Date().toLocaleDateString("pt-BR")}</p>${linhas}</body></html>`);
  doc.close();
  setTimeout(() => { ifr.contentWindow.focus(); ifr.contentWindow.print(); setTimeout(() => ifr.remove(), 1000); }, 200);
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js");
}
