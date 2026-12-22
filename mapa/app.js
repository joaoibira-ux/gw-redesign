const firebaseConfig = {
  apiKey: "AIzaSyBaqROPsywPgtKjQU7cs1ke1WaqDFhWwn0",
  authDomain: "sistema-gw-36566.firebaseapp.com",
  projectId: "sistema-gw-36566",
  storageBucket: "sistema-gw-36566.firebasestorage.app",
  messagingSenderId: "472820177992",
  appId: "1:472820177992:web:2e1b98c9f6ac3a823d0c7d"
};

const VERSAO = "3.29";
document.getElementById("versao-app").textContent = "v" + VERSAO;

firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();

function escHtml(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

function ordemServico(nome) {
  const n = (nome || "").toLowerCase();
  if (n.includes("tratamento"))                         return 0;
  if (n.includes("pasta"))                              return 1;
  if (n.includes("emassamento") || n.includes("massa")) return 2;
  if (n.includes("textura"))                            return 3;
  return 99;
}

// Mesmo bug/correção de folha/app.js (2026-09-17): "Textura Predes Wc e
// Cozinha" e "Pintuta do Teto Texturado" caíam os dois em "Textura", e
// "Pintura Demao 1"/"Pintura Demao 2" eram cortados em 10 caracteres e
// viravam os dois "Pintura De" — dois pares de células idênticas, dava
// pra achar que os serviços novos nem tinham aparecido no mapa.
function nomeAbrev(nome) {
  const n = (nome || "").toLowerCase();
  if (n.includes("tratamento")) return "Tratamento";
  if (n.includes("pasta"))      return "Gesso";
  if (n.includes("emassamento") || n.includes("massa")) return "Massa";
  if (n.includes("textura") && n.includes("wc")) return "Textura WC";
  if (n.includes("textura"))    return "Textura";
  const demao = n.match(/dem[aã]o\s*(\d+)/);
  if (demao) return "Demão " + demao[1];
  if (n.includes("revis")) return "Revisão";
  return (nome || "").substring(0, 10);
}

// Mescla um item de serviço do local com o nome configurado para o Mapa
// (campo "Nome no Mapa" cadastrado no app Serviços)
function servicoComNomeMapa(s) {
  const disp = servicosCache[s.id];
  return disp && disp.nomeMapa ? { ...s, nomeMapa: disp.nomeMapa } : s;
}

// Identificações agora podem ter um prefixo de torre/fase antes do bloco
// (ex: "K2A01" = torre K2, bloco A, apto 01) — separa prefixo, letra do
// bloco e número, pegando a letra+número sempre no FINAL da string.
// Continua funcionando pra identificações antigas sem prefixo (ex: "A01",
// onde prefix fica "").
function parseId(id) {
  const m = id.match(/^(.*?)([A-Z]+)(\d+)$/);
  return m ? { prefix: m[1], block: m[2], num: parseInt(m[3]) } : null;
}

// "K2" -> "KEL2 ", "K1" -> "KEL1 " etc. — rótulo de torre/fase mostrado
// antes de "BLOCO X" no mapa. Sem prefixo (identificação antiga), retorna
// string vazia.
function labelPrefixoBloco(prefix) {
  if (!prefix) return '';
  const m = prefix.match(/^K(\d+)$/);
  return (m ? `KEL${m[1]}` : prefix) + ' ';
}

// Agrupa locais por torre+bloco e pavimento — a chave inclui o prefixo
// (não só a letra) pra não misturar blocos de mesma letra em torres
// diferentes (ex: "K2B" e "K1B" são blocos B distintos).
function groupByBloco(data) {
  const blocos = {};
  data.forEach(local => {
    const parsed = parseId(local.identificacao);
    if (!parsed) return;
    const { prefix, block, num } = parsed;
    const key = prefix + block;
    if (!blocos[key]) blocos[key] = { prefix, block, ground: {}, upper: {} };
    if (num >= 100) blocos[key].upper[num - 100] = local;
    else            blocos[key].ground[num]       = local;
  });
  return blocos;
}

// Hall dos Aptos (pedido do João, 2026-09-17): 1 bloco pode ter vários
// halls (ex: bloco de 16 aptos tem 2, bloco de 20 tem 3) — cada hall
// pertence a um bloco específico, então usa o MESMO prefixo+letra de
// bloco da identificação dos apartamentos (ex: "K2A90"), só o número muda
// livremente. Agrupa por bloco pra entrar dentro da seção daquele bloco
// no mapa, junto dos apartamentos dele.
function groupHallsByBloco(halls) {
  const porBloco = {};
  halls.forEach(local => {
    const parsed = parseId(local.identificacao);
    if (!parsed) return;
    const key = parsed.prefix + parsed.block;
    if (!porBloco[key]) porBloco[key] = [];
    porBloco[key].push(local);
  });
  return porBloco;
}

// Monta colunas: par (ímpar=topo, par=base), do maior para o menor
function buildCols(wing) {
  const nums = Object.keys(wing).map(Number);
  if (!nums.length) return [];
  const maxNum    = Math.max(...nums);
  const highOdd   = maxNum % 2 === 0 ? maxNum - 1 : maxNum;
  const cols = [];
  for (let odd = highOdd; odd >= 1; odd -= 2) {
    cols.push({ odd, even: odd + 1, oddLocal: wing[odd], evenLocal: wing[odd + 1] });
  }
  return cols;
}

// Lista de serviços de um local — compartilhada entre o grid de
// apartamentos (renderAptCell) e a seção separada de Centros Comunitários
// (renderCentroComunitarioCell), que não passam pelo agrupamento por
// torre/bloco (identificação não segue o padrão K2A01).
function renderServicosDoLocal(local) {
  const servs = [...(local.servicos || [])].map(servicoComNomeMapa).sort((a, b) => ordemServico(a.nome) - ordemServico(b.nome));
  return servs.map(s =>
    `<div class="apt-serv ${s.status}${s.status === 'pendente' && s.reservadoPara ? ' reservado' : ''}"
          data-reservado="${escHtml((s.reservadoPara && s.reservadoPara.nome) || '')}"
          data-apt="${escHtml(local.identificacao)}"
          data-localid="${escHtml(local.id)}"
          data-fiscal="${escHtml((s.fiscal && s.fiscal.nome) || '')}"
          data-nome="${escHtml(s.nome)}"
          data-status="${s.status}"
          data-executor="${escHtml((s.executor && s.executor.nome) || s.concluidoPor || '')}"
          data-funcionario="${escHtml((s.funcionario && s.funcionario.nome) || '')}"
          data-valor="${s.valorPago || ''}"
          data-data="${escHtml(s.dataPagamento || '')}"
          data-dataregistro="${escHtml(s.dataRegistro || '')}"
          onclick="verServico(event,this)">${s.nomeMapa ? escHtml(s.nomeMapa) : nomeAbrev(s.nome)}</div>`
  ).join("");
}

function renderAptCell(local) {
  if (!local) return `<div class="apt-vazio"></div>`;
  const numPart = (local.identificacao.match(/\d+$/) || [local.identificacao])[0];
  return `
    <div class="apt-cell">
      <div class="apt-header">Apt: ${escHtml(numPart)}</div>
      ${renderServicosDoLocal(local)}
    </div>`;
}

// Centro Comunitário (pedido do João, 2026-09-17): tipo de local separado
// dos apartamentos, sem torre/bloco/número — mostra a identificação
// completa numa célula mais larga, numa seção própria fora do
// agrupamento por bloco.
function renderCentroComunitarioCell(local) {
  return `
    <div class="apt-cell cc-cell">
      <div class="apt-header">${escHtml(local.identificacao)}</div>
      ${renderServicosDoLocal(local)}
    </div>`;
}

function renderCentrosComunitarios(centros) {
  if (!centros.length) return "";
  return `
    <div class="bloco">
      <div class="bloco-label">CENTROS COMUNITÁRIOS</div>
      <div class="bloco-body">
        <div class="wing cc-wing" style="grid-template-columns:repeat(${centros.length},110px)">
          ${centros.map(renderCentroComunitarioCell).join("")}
        </div>
      </div>
    </div>`;
}

function renderHallsRow(halls) {
  if (!halls || !halls.length) return "";
  const ordenados = [...halls].sort((a, b) => a.identificacao.localeCompare(b.identificacao));
  return `<div class="corredor"></div>
    <div class="wing cc-wing" style="grid-template-columns:repeat(${ordenados.length},90px)">
      ${ordenados.map(renderCentroComunitarioCell).join("")}
    </div>`;
}

function verServico(e, el) {
  e.stopPropagation();
  const apt      = el.dataset.apt;
  const nome     = el.dataset.nome;
  const status   = el.dataset.status;
  const executor      = el.dataset.executor;
  const funcionario   = el.dataset.funcionario;
  const valor         = el.dataset.valor;
  const data          = el.dataset.data;
  const dataRegistro  = el.dataset.dataregistro;
  const fiscal        = el.dataset.fiscal;
  const reservado     = el.dataset.reservado;
  _servicoPopup = { localId: el.dataset.localid, nome };

  const fmtValor = v => v ? "R$ " + parseFloat(v).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "—";

  const statusLabel = { concluido: "Concluído ✓", em_pagamento: "⏳ Na folha", pendente: "Pendente" };
  let html = `
    <div class="pop-linha"><span class="pop-label">Apt</span><span>${escHtml(apt)}</span></div>
    <div class="pop-linha"><span class="pop-label">Serviço</span><span>${escHtml(nome)}</span></div>
    <div class="pop-linha"><span class="pop-label">Status</span><span class="info-status ${status}">${statusLabel[status] || status}</span></div>`;
  if (status === "concluido") {
    html += `
    <div class="pop-linha"><span class="pop-label">Executor</span><span>${escHtml(executor) || "—"}</span></div>
    <div class="pop-linha"><span class="pop-label">Data</span><span>${escHtml(data) || "—"}</span></div>
    <div class="pop-linha"><span class="pop-label">Valor pago</span><span>${fmtValor(valor)}</span></div>`;
  } else if (status === "em_pagamento") {
    html += `
    <div class="pop-linha"><span class="pop-label">Funcionário</span><span>${escHtml(funcionario) || "—"}</span></div>
    <div class="pop-linha"><span class="pop-label">Registro</span><span>${escHtml(dataRegistro) || "—"}</span></div>`;
  }
  html += `
    <div class="pop-linha"><span class="pop-label">Fiscal</span><span>${escHtml(fiscal) || "—"}</span></div>
    <button class="btn-fiscal" onclick="abrirEscolhaFiscal(event)">👷 ${fiscal ? "Trocar" : "Definir"} fiscal</button>`;
  // Alterar o mapa: só o PIN 2248, com a senha 6535 (pedido do João,
  // 2026-11-21 — é o caminho pra destravar uma ficha de serviço em conflito).
  if ((status === "concluido" || status === "em_pagamento") && sessionStorage.getItem("gw_pin") === "2248") {
    html += `
    <button class="btn-fiscal" onclick="voltarParaPendente(event)">↩ Voltar para pendente</button>`;
  }
  if (status === "pendente") {
    html += `
    <div class="pop-linha"><span class="pop-label">Reservado</span><span>${escHtml(reservado) || "—"}</span></div>
    <button class="btn-fiscal btn-reserva" onclick="abrirEscolhaReserva(event)">🔒 ${reservado ? "Trocar reserva" : "Reservar p/ funcionário"}</button>`;
  }

  const popup = document.getElementById("popup-det");
  popup.querySelector(".pop-body").innerHTML = html;

  const rect  = el.getBoundingClientRect();
  const vv    = window.visualViewport;
  const scale = vv ? vv.scale      : 1;
  const offL  = vv ? vv.offsetLeft : 0;
  const offT  = vv ? vv.offsetTop  : 0;

  // Posição inicial: abaixo e alinhado ao elemento clicado
  let left = offL + rect.left   / scale;
  let top  = offT + rect.bottom / scale + 4;

  popup.style.left    = left + "px";
  popup.style.top     = top  + "px";
  popup.style.display = "block";

  // Agora lê as coordenadas REAIS do popup no visual viewport e corrige
  const pr  = popup.getBoundingClientRect();
  const vvW = vv ? vv.width  : window.innerWidth;
  const vvH = vv ? vv.height : window.innerHeight;
  const pad = 6;

  if (pr.right  > vvW - pad) { left -= (pr.right  - vvW + pad) / scale; popup.style.left = left + "px"; }
  if (pr.left   < pad)       { left += (pad - pr.left)          / scale; popup.style.left = left + "px"; }
  if (pr.bottom > vvH - pad) {
    popup.style.top = (offT + rect.top / scale - popup.offsetHeight - 4) + "px";
  }
}

// Fiscal (corresponsável) de cada serviço — pedido do João, 2026-11-02: quem
// responde pela qualidade daquele serviço naquele local. Só registro, não
// mexe em pagamento. Fica em locais/{id}.servicos[].fiscal = {id, nome}.
// Só PIN 2248 ou 1176 define/troca.
let _servicoPopup = null;

function _pinFiscalOk() {
  let pin = sessionStorage.getItem("gw_pin") || "";
  if (pin === "2248" || pin === "1176") return true;
  const p = prompt("Digite seu PIN:");
  if (p === null) return false;
  if (p.trim() !== "2248" && p.trim() !== "1176") { alert("PIN não autorizado."); return false; }
  sessionStorage.setItem("gw_pin", p.trim());
  return true;
}

// 2912: só consulta, sem aviso (pedido do João, 2026-11-12).
const SO_LEITURA = sessionStorage.getItem("gw_auth") === "cadastro" && sessionStorage.getItem("gw_pin") === "2912";

async function abrirEscolhaFiscal(e) {
  e.stopPropagation();
  if (SO_LEITURA) return;
  if (!_servicoPopup || !_pinFiscalOk()) return;
  const snap = await db.collection("funcionarios").get();
  const ativos = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(f => f.ativo !== false)
    .sort((a, b) => (a.nome || "").localeCompare(b.nome || "", "pt-BR"));
  const body = document.getElementById("popup-det").querySelector(".pop-body");
  body.innerHTML = `
    <div class="pop-linha"><span class="pop-label">Serviço</span><span>${escHtml(_servicoPopup.nome)}</span></div>
    <select id="sel-fiscal" class="sel-fiscal">
      <option value="">— Sem fiscal —</option>
      ${ativos.map(f => `<option value="${escHtml(f.id)}">${escHtml(f.nome)}</option>`).join("")}
    </select>
    <button class="btn-fiscal" onclick="salvarFiscal(event)">Salvar</button>`;
}

async function salvarFiscal(e) {
  e.stopPropagation();
  if (!_servicoPopup) return;
  const sel = document.getElementById("sel-fiscal");
  const fiscal = sel.value ? { id: sel.value, nome: sel.options[sel.selectedIndex].text } : null;
  const local = locaisData.find(l => l.id === _servicoPopup.localId);
  if (!local) return;
  const servicos = (local.servicos || []).map(s => {
    if (s.nome !== _servicoPopup.nome) return s;
    const novo = { ...s };
    if (fiscal) novo.fiscal = fiscal; else delete novo.fiscal;
    return novo;
  });
  try {
    await db.collection("locais").doc(local.id).update({ servicos });
    fecharInfo();
  } catch (err) {
    alert("Erro ao salvar: " + (err.message || err));
  }
}

// Reserva de serviço pra um funcionário (pedido do João, 2026-11-11, só
// Gesso; liberada pra qualquer serviço pendente em 2026-12-22): o
// serviço pendente fica azul claro no mapa e na Folha só esse funcionário
// pode apontá-lo. Fica em locais/{id}.servicos[].reservadoPara = {id, nome}.
// Mesmos PINs do fiscal.
function ehGesso(nome) {
  return (nome || "").toLowerCase().includes("pasta");
}

async function abrirEscolhaReserva(e) {
  e.stopPropagation();
  if (SO_LEITURA) return;
  if (!_servicoPopup || !_pinFiscalOk()) return;
  const snap = await db.collection("funcionarios").get();
  const ativos = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(f => f.ativo !== false)
    .sort((a, b) => (a.nome || "").localeCompare(b.nome || "", "pt-BR"));
  const body = document.getElementById("popup-det").querySelector(".pop-body");
  body.innerHTML = `
    <div class="pop-linha"><span class="pop-label">Serviço</span><span>${escHtml(_servicoPopup.nome)}</span></div>
    <select id="sel-reserva" class="sel-fiscal">
      <option value="">— Sem reserva —</option>
      ${ativos.map(f => `<option value="${escHtml(f.id)}">${escHtml(f.nome)}</option>`).join("")}
    </select>
    <button class="btn-fiscal" onclick="salvarReserva(event)">Salvar</button>`;
}

async function salvarReserva(e) {
  e.stopPropagation();
  if (!_servicoPopup) return;
  const sel = document.getElementById("sel-reserva");
  const reserva = sel.value ? { id: sel.value, nome: sel.options[sel.selectedIndex].text } : null;
  const local = locaisData.find(l => l.id === _servicoPopup.localId);
  if (!local) return;
  const servicos = (local.servicos || []).map(s => {
    if (s.nome !== _servicoPopup.nome) return s;
    const novo = { ...s };
    if (reserva) novo.reservadoPara = reserva; else delete novo.reservadoPara;
    return novo;
  });
  try {
    await db.collection("locais").doc(local.id).update({ servicos });
    fecharInfo();
  } catch (err) {
    alert("Erro ao salvar: " + (err.message || err));
  }
}

async function voltarParaPendente(e) {
  e.stopPropagation();
  if (!_servicoPopup || sessionStorage.getItem("gw_pin") !== "2248") return;
  const senha = prompt("VOLTAR ESTE SERVIÇO PARA PENDENTE?\n\nDigite a senha:");
  if (senha === null) return;
  if (senha !== "6535") { alert("Acesso não autorizado."); return; }
  const local = locaisData.find(l => l.id === _servicoPopup.localId);
  if (!local) return;
  const servicos = (local.servicos || []).map(s => {
    if (s.nome !== _servicoPopup.nome) return s;
    // Guarda como estava, pra não perder quem fez e quanto foi pago.
    const anterior = { status: s.status, executor: s.executor || null, funcionario: s.funcionario || null,
      valorPago: s.valorPago ?? null, dataPagamento: s.dataPagamento || null, dataRegistro: s.dataRegistro || null,
      alteradoEm: new Date().toISOString() };
    const novo = { ...s, status: "pendente", historico: [...(s.historico || []), anterior] };
    ["executor", "funcionario", "valorPago", "dataPagamento", "dataRegistro"].forEach(k => delete novo[k]);
    return novo;
  });
  try {
    await db.collection("locais").doc(local.id).update({ servicos });
    fecharInfo();
  } catch (err) {
    alert("Erro ao salvar: " + (err.message || err));
  }
}

function fecharInfo() {
  document.getElementById("popup-det").style.display = "none";
}

const ORDEM_CATEGORIA = ["Tratamento", "Gesso", "Massa", "Textura", "Textura wc"];

// Mesma categoria mostrada na célula do apartamento: usa o "Nome no Mapa"
// cadastrado no serviço quando existir (é o que separa "Textura" de
// "Textura wc", por exemplo), senão cai no fallback de nomeAbrev.
function categoriaTotal(s) {
  const disp = servicosCache[s.id];
  return (disp && disp.nomeMapa) ? disp.nomeMapa : nomeAbrev(s.nome);
}

function mostrarTotaisConcluidos() {
  const podeVerValores = sessionStorage.getItem("gw_auth") === "completo";
  const fmtValor = v => "R$ " + v.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");

  const porCategoria = {};
  let qtdGeral = 0, totalGeral = 0;

  locaisData.forEach(local => {
    (local.servicos || []).forEach(s => {
      if (s.status !== "concluido") return;
      const cat = categoriaTotal(s);
      const valorMedicao = (servicosCache[s.id] && servicosCache[s.id].medicao) || 0;
      if (!porCategoria[cat]) porCategoria[cat] = { qtd: 0, valor: 0 };
      porCategoria[cat].qtd   += 1;
      porCategoria[cat].valor += valorMedicao;
      if (cat !== "Tratamento") {
        qtdGeral   += 1;
        totalGeral += valorMedicao;
      }
    });
  });

  const categorias = Object.keys(porCategoria)
    .filter(c => c !== "Tratamento")
    .sort((a, b) => {
      const ia = ORDEM_CATEGORIA.indexOf(a), ib = ORDEM_CATEGORIA.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  const tratamento = porCategoria["Tratamento"];

  const body = document.getElementById("totais-body");
  if (qtdGeral === 0 && !tratamento) {
    body.innerHTML = '<p style="font-size:0.78rem;color:#aaa;padding:6px 0">Nenhum serviço concluído ainda.</p>';
  } else {
    const subtitulo = podeVerValores
      ? '<p style="font-size:0.62rem;color:#999;margin-bottom:6px">Valores de medição</p>'
      : "";
    const linha = (cat, dados) => `
      <div class="pop-linha">
        <span class="pop-label">${escHtml(cat)} (${dados.qtd})</span>
        ${podeVerValores ? `<span>${fmtValor(dados.valor)}</span>` : ""}
      </div>`;
    body.innerHTML = subtitulo
      + categorias.map(cat => linha(cat, porCategoria[cat])).join("")
      + `
      <div class="pop-linha total-linha">
        <span class="pop-label">Total (${qtdGeral})</span>
        ${podeVerValores ? `<span>${fmtValor(totalGeral)}</span>` : ""}
      </div>`
      + (tratamento ? `
      <div class="pop-linha tratamento-linha">
        <span class="pop-label">Tratamento (${tratamento.qtd}) <em>— à parte, não entra no total</em></span>
        ${podeVerValores ? `<span>${fmtValor(tratamento.valor)}</span>` : ""}
      </div>` : "");
  }

  document.getElementById("modal-totais").style.display = "flex";
}

function fecharTotais() {
  document.getElementById("modal-totais").style.display = "none";
}

// Fecha ao clicar fora do popup
document.addEventListener("click", function(e) {
  const popup = document.getElementById("popup-det");
  if (popup && popup.style.display !== "none" && !popup.contains(e.target)) {
    fecharInfo();
  }
});

function renderWing(cols) {
  const n = cols.length;
  return `
    <div class="wing" style="grid-template-columns:repeat(${n},30px)">
      ${cols.map(c => renderAptCell(c.oddLocal)).join("")}
      ${cols.map(c => renderAptCell(c.evenLocal)).join("")}
    </div>`;
}

function render(data) {
  const centros = data.filter(l => l.tipo === 'Centro Comunitário');
  const halls = data.filter(l => l.tipo === 'Hall dos Aptos');
  const apartamentos = data.filter(l => l.tipo !== 'Centro Comunitário' && l.tipo !== 'Hall dos Aptos');
  const blocos = groupByBloco(apartamentos);
  const hallsPorBloco = groupHallsByBloco(halls);
  const chaves = Object.keys(blocos).sort();

  if (!chaves.length && !centros.length) {
    document.getElementById("mapa").innerHTML =
      '<p class="empty">Nenhum local cadastrado.</p>';
    return;
  }

  document.getElementById("mapa").innerHTML =
    renderCentrosComunitarios(centros) +
    chaves.map(chave => {
      const { prefix, block, ground, upper } = blocos[chave];
      const gCols = buildCols(ground);
      const uCols = buildCols(upper);
      return `
        <div class="bloco">
          <div class="bloco-label">${labelPrefixoBloco(prefix)}BLOCO ${block}</div>
          <div class="bloco-body">
            ${gCols.length ? renderWing(gCols) : ""}
            ${uCols.length ? `<div class="corredor"></div>${renderWing(uCols)}` : ""}
            ${renderHallsRow(hallsPorBloco[chave])}
          </div>
        </div>`;
    }).join("");
}

let locaisData   = [];
let servicosCache = {};

function renderAtual() {
  render(locaisData);
}

// Snapshot automático do mapa antes do fechamento da folha/medição: a página é
// aberta em um iframe oculto com ?snapshot=1, captura a imagem assim que os
// dados carregarem e avisa a janela pai (postMessage) quando terminar.
const SNAPSHOT_MODE = new URLSearchParams(window.location.search).get("snapshot") === "1";
let _locaisProntos  = false;
let _servicosProntos = false;

function avisarPai(ok) {
  if (window._snapshotFeito) return;
  window._snapshotFeito = true;
  try { window.parent.postMessage({ mapaSnapshotDone: true, ok }, "*"); } catch (e) {}
}

async function capturarEEnviarSnapshotMapa() {
  // #mapa tem overflow-y: auto (rolagem interna) e cada .bloco-body tem
  // overflow-x: auto — sem isso, o html2canvas só capturava o que cabia na
  // "tela" visível, cortando os últimos blocos. Remove temporariamente os
  // overflows pra expor o conteúdo inteiro antes de capturar.
  const elementos = [document.getElementById("mapa"), ...document.querySelectorAll(".bloco-body")];
  const estados = elementos.map(el => ({ el, overflow: el.style.overflow, height: el.style.height }));
  elementos.forEach(el => { el.style.overflow = "visible"; });
  document.getElementById("mapa").style.height = "auto";

  try {
    const largura = document.body.scrollWidth;
    const altura  = document.body.scrollHeight;
    const canvas = await html2canvas(document.body, {
      scale: 1.6,
      useCORS: true,
      backgroundColor: "#ffffff",
      width: largura,
      height: altura,
      windowWidth: largura,
      windowHeight: altura
    });
    const blob = await new Promise(r => canvas.toBlob(r, "image/jpeg", 0.88));
    const formData = new FormData();
    formData.append("chat_id", "1672059919");
    formData.append("photo", blob, "mapa-gw.jpg");
    formData.append("caption", `🗺️ Mapa de Execução — antes do fechamento (${new Date().toLocaleDateString("pt-BR", { day: "2-digit", month: "long", year: "numeric" })})`);
    const res = await fetch("https://api.telegram.org/bot7469790318:AAEFzcPeS_MG6vvmKrhiZjVWXv1m9J0PTk4/sendPhoto", {
      method: "POST", body: formData
    });
    return res.ok;
  } catch (e) {
    return false;
  } finally {
    estados.forEach(({ el, overflow, height }) => { el.style.overflow = overflow; el.style.height = height; });
  }
}

function tentarCapturarSnapshot() {
  if (!SNAPSHOT_MODE || !_locaisProntos || !_servicosProntos || window._snapshotFeito) return;
  setTimeout(async () => {
    const ok = await capturarEEnviarSnapshotMapa();
    avisarPai(ok);
  }, 500); // pequena espera para garantir que o DOM terminou de pintar
}

if (SNAPSHOT_MODE) {
  setTimeout(() => avisarPai(false), 15000); // rede de segurança local
}

db.collection("locais").orderBy("identificacao", "asc").onSnapshot(snap => {
  locaisData = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  renderAtual();
  _locaisProntos = true;
  tentarCapturarSnapshot();
}, err => {
  console.error(err);
  document.getElementById("mapa").innerHTML =
    '<p class="empty">Erro ao conectar.</p>';
  avisarPai(false);
});

db.collection("servicos").onSnapshot(snap => {
  servicosCache = {};
  snap.forEach(d => { servicosCache[d.id] = d.data(); });
  renderAtual();
  _servicosProntos = true;
  tentarCapturarSnapshot();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js");
}
