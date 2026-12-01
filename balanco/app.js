const VERSAO = "1.2";
document.getElementById("versao-app").textContent = "v" + VERSAO;

firebase.initializeApp({
  apiKey: "AIzaSyBaqROPsywPgtKjQU7cs1ke1WaqDFhWwn0",
  authDomain: "sistema-gw-36566.firebaseapp.com",
  projectId: "sistema-gw-36566",
  storageBucket: "sistema-gw-36566.firebasestorage.app",
  messagingSenderId: "472820177992",
  appId: "1:472820177992:web:2e1b98c9f6ac3a823d0c7d"
});
const db = firebase.firestore();

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtMoeda(v) {
  const sinal = v < 0 ? "- " : "";
  return sinal + "R$ " + Math.abs(v || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function parseData(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec((s || "").trim());
  if (!m) return null;
  const [, d, mo, a] = m;
  const ano = a.length === 2 ? "20" + a : a;
  return new Date(Number(ano), Number(mo) - 1, Number(d));
}

// Mesmos valores-base e mesma lógica de origem->saldo já usadas em
// caixa/relatorio.html (atualizaTotaisGlobais) — duplicado aqui de propósito
// (mesmo padrão do resto do sistema: cada módulo é um arquivo isolado, sem
// import compartilhado). Se a lógica de origem mudar lá, replicar aqui.
const HORACIO_BASE = -136306.23;
const JOAO_BASE     = -32250;

function calcularSaldosCaixa(lancamentos) {
  let cefE = 0, cefS = 0, interE = 0, interS = 0, horacioSaidas = 0, joaoE = 0;
  lancamentos.forEach(r => {
    if (r.origem === "ANE->GW-INTER") {
      cefS   += r.saida || 0;
      interE += r.saida || 0;
    } else if (r.origem === "JOAO->CREDITO DE PROLABORE") {
      joaoE -= r.saida || 0;
    } else if (r.origem === "ANE->JOAO") {
      cefS  += r.saida || 0;
      joaoE += r.saida || 0;
    } else if (r.origem === "JOAO->JOAO") {
      interS += r.saida || 0;
      joaoE  += r.saida || 0;
    } else if (r.origem === "JOAO->HORACIO") {
      interS        += r.saida || 0;
      horacioSaidas += r.saida || 0;
    } else if (r.origem === "ANE->RETENCAO PARADIGMA 5%" || r.origem === "JOAO->RETENCAO PARADIGMA 5%") {
      if (r.origem === "ANE->RETENCAO PARADIGMA 5%") cefS += r.saida || 0;
      else interS += r.saida || 0;
    } else if (r.origem === "ANE->HORACIO") {
      cefS          += r.saida || 0;
      horacioSaidas += r.saida || 0;
    } else if (r.origem === "ANE->FOLHA DE PAGAMENTO") {
      cefS += r.saida || 0;
    } else if (r.origem === "ANE->PASSAGENS") {
      cefS += r.saida || 0;
    } else if (r.origem === "ANE->ADIANTAMENTO" || r.origem === "ANE->ANTECIPACAO") {
      cefS += r.saida || 0;
    } else if (r.origem === "JOAO->ADIANTAMENTO" || r.origem === "JOAO->ANTECIPACAO") {
      interS += r.saida || 0;
    } else if (r.origem === "JOAO->CTAS A RECEBER") {
      interS += r.saida || 0;
    } else if (r.origem === "JOAO->BAIXA CTAS A RECEBER") {
      interE += r.entrada || 0;
    } else if (r.origem === "ANE->BAIXA CTAS A RECEBER") {
      cefE += r.entrada || 0;
    } else if (r.origem === "JOAO->CTAS A PAGAR") {
      interE += r.entrada || 0;
    } else if (r.origem === "JOAO->BAIXA CTAS A PAGAR") {
      interS += r.saida || 0;
    } else if (r.origem === "ANE->BAIXA CTAS A PAGAR") {
      cefS += r.saida || 0;
    } else if (r.origem === "ANE") {
      cefE += r.entrada || 0;
      cefS += r.saida   || 0;
    } else if (r.origem === "JOAO") {
      interE += r.entrada || 0;
      interS += r.saida   || 0;
    } else if (r.origem === "ANE->CREDITO A REPASSAR P BBS FOMENTO" || r.origem === "ANE->EMPRESTIMO") {
      cefE += r.entrada || 0;
    }
  });
  return {
    cef: cefE - cefS,
    inter: interE - interS,
    joao: JOAO_BASE + joaoE,
    horacio: HORACIO_BASE + horacioSaidas
  };
}

function blocoLinha(id, label, valor, cor, itens, linhaFn, vazio) {
  const detalhe = itens.length
    ? itens.map(linhaFn).join("")
    : `<div class="detalhe-vazio">${vazio}</div>`;
  return `
    <div class="bal-linha" onclick="toggleDetalhe('${id}')">
      <span class="bal-label">${label}</span>
      <span class="bal-valor ${cor}">${fmtMoeda(valor)}</span>
    </div>
    <div class="bal-detalhe" id="detalhe-${id}" style="display:none">${detalhe}</div>`;
}

function toggleDetalhe(id) {
  const el = document.getElementById(`detalhe-${id}`);
  el.style.display = el.style.display === "none" ? "block" : "none";
}

function linhaSimples(label, valor) {
  return `<div class="detalhe-linha"><span>${escHtml(label)}</span><span>${fmtMoeda(valor)}</span></div>`;
}

async function carregar() {
  document.getElementById("conteudo").innerHTML = '<div class="loading">Carregando...</div>';
  try {
    const [lancSnap, receberSnap, pagarSnap, balSnap, medSnap] = await Promise.all([
      db.collection("lancamentos").get(),
      db.collection("contasReceber").get(),
      db.collection("contasPagar").get(),
      db.collection("balancos").get(),
      db.collection("medicoes").get(),
    ]);
    _balancos = balSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    _medicoes = medSnap.docs.map(d => ({ id: d.id, ...d.data() }));

    const lancamentos = lancSnap.docs.map(d => d.data());
    const saldos = calcularSaldosCaixa(lancamentos);

    // Contas a Receber em aberto
    const itensReceber = receberSnap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(c => c.status === "aberto");
    const totalReceber = itensReceber.reduce((s, c) => s + (Number(c.valor) || 0), 0);

    // Contas a Pagar em aberto
    const itensPagar = pagarSnap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(c => c.status === "aberto");
    const totalPagar = itensPagar.reduce((s, c) => s + (Number(c.valor) || 0), 0);

    // Almoxarifado e "A Receber de Sócios" saíram do Ativo (pedido do João,
    // 2026-12-01). "A Pagar a Sócios" continua no Passivo.
    renderizar({ saldos, itensReceber, totalReceber, itensPagar, totalPagar });
  } catch (e) {
    console.error(e);
    document.getElementById("conteudo").innerHTML = '<p class="empty">Erro ao carregar. Tente novamente.</p>';
  }
}

function renderizar(d) {
  const { saldos } = d;

  const itensSociosPagar = [];
  if (saldos.joao < 0)    itensSociosPagar.push({ label: "João Albérico", valor: -saldos.joao });
  if (saldos.horacio < 0) itensSociosPagar.push({ label: "Horácio Forte", valor: -saldos.horacio });
  const totalSociosPagar = itensSociosPagar.reduce((s, i) => s + i.valor, 0);

  const caixaBancos = saldos.cef + saldos.inter;
  const itensCaixa = [
    { label: "CEF (ANE)", valor: saldos.cef },
    { label: "INTER (JOAO)", valor: saldos.inter }
  ];

  const totalAtivo = caixaBancos + d.totalReceber;
  const totalPassivo = d.totalPagar + totalSociosPagar;
  const patrimonioLiquido = totalAtivo - totalPassivo;
  const cor = patrimonioLiquido >= 0 ? "positivo" : "negativo";

  _fotoAtual = {
    caixaCef: saldos.cef, caixaInter: saldos.inter, caixaBancos,
    contasReceber: d.totalReceber, contasPagar: d.totalPagar,
    sociosPagar: itensSociosPagar.map(i => ({ nome: i.label, valor: i.valor })), totalSociosPagar,
    totalAtivo, totalPassivo, patrimonioLiquido
  };

  document.getElementById("conteudo").innerHTML = renderBalancosPeriodo() + `
    <div class="bal-secao-titulo">ATIVO</div>
    <div class="bal-card">
      ${blocoLinha("caixa", "Caixa e Bancos", caixaBancos, "positivo", itensCaixa, i => linhaSimples(i.label, i.valor), "—")}
      ${blocoLinha("receber", "Contas a Receber", d.totalReceber, "positivo", d.itensReceber, c => linhaSimples(c.descricao, c.valor), "Nenhuma conta a receber em aberto.")}
      <div class="bal-sep forte"></div>
      <div class="bal-linha bal-total">
        <span class="bal-label">Total do Ativo</span>
        <span class="bal-valor positivo">${fmtMoeda(totalAtivo)}</span>
      </div>
    </div>

    <div class="bal-secao-titulo">PASSIVO</div>
    <div class="bal-card">
      ${blocoLinha("pagar", "Contas a Pagar", d.totalPagar, "negativo", d.itensPagar, c => linhaSimples(c.descricao, c.valor), "Nenhuma conta a pagar em aberto.")}
      ${blocoLinha("socios-pagar", "A Pagar a Sócios", totalSociosPagar, "negativo", itensSociosPagar, i => linhaSimples(i.label, i.valor), "Nenhum sócio com saldo negativo.")}
      <div class="bal-sep forte"></div>
      <div class="bal-linha bal-total">
        <span class="bal-label">Total do Passivo</span>
        <span class="bal-valor negativo">${fmtMoeda(d.totalPagar + totalSociosPagar)}</span>
      </div>
    </div>

    <div class="bal-card bal-resultado-card">
      <div class="bal-linha bal-resultado">
        <span class="bal-label">Patrimônio Líquido</span>
        <span class="bal-valor ${cor}">${fmtMoeda(patrimonioLiquido)}</span>
      </div>
    </div>
    <p class="bal-nota">Toque numa linha pra ver o detalhamento.</p>
  `;
}

// ── Balanços quinzenais (pedido do João, 2026-12-01) ─────────────────────
// Todo dia 15 e todo fim de mês fecha um balanço (junto com a folha do
// mesmo período). Antes de fechar, confere se a medição do período foi
// registrada (módulo Medições: a primeira registrada depois do fim do período). Enquanto houver
// balanço pendente, a função lembreteBalancoPendente (functions/index.js)
// manda WhatsApp pro João todo dia. Fechar = gravar em balancos/{AAAA-MM-DD
// do fim do período} uma foto dos valores do balanço no momento.
const INICIO_BALANCOS = new Date(2026, 10, 30); // primeiro período: 16–30/11/2026
const PIN_COMPLETO = "2248";
let _balancos = [], _medicoes = [], _fotoAtual = null;

const isoDe = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const dmy = d => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
const deIso = s => { const [a, m, d] = s.split("-").map(Number); return new Date(a, m - 1, d); };

// Último fim de período (dia 15 ou último dia do mês) que já chegou.
function ultimoFimPeriodo(hoje) {
  const h = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  const ultimoDia = new Date(h.getFullYear(), h.getMonth() + 1, 0).getDate();
  if (h.getDate() === ultimoDia) return h;
  if (h.getDate() >= 15) return new Date(h.getFullYear(), h.getMonth(), 15);
  return new Date(h.getFullYear(), h.getMonth(), 0);
}
function inicioDoPeriodo(fim) {
  return new Date(fim.getFullYear(), fim.getMonth(), fim.getDate() === 15 ? 1 : 16);
}
// Medição do período = a(s) primeira(s) medição(ões) REGISTRADA(S) depois do
// fim do período (pedido do João, 2026-12-01): o balanço de 16–30/11 usa a
// medição registrada a partir de 01/12; o de 01–15/12, a registrada a partir
// de 16/12. Janela: do dia seguinte ao fim até o fim do período seguinte.
// Data de registro = criadoEm (cai pro campo "data" se não houver).
function fimPeriodoSeguinte(fim) {
  return fim.getDate() === 15 ? new Date(fim.getFullYear(), fim.getMonth() + 1, 0) : new Date(fim.getFullYear(), fim.getMonth() + 1, 15);
}
function dataRegistroMedicao(m) {
  const c = m.criadoEm && m.criadoEm.toDate ? m.criadoEm.toDate() : null;
  return c ? new Date(c.getFullYear(), c.getMonth(), c.getDate()) : parseData(m.data);
}
function medicoesDoPeriodo(ini, fim) {
  const ate = fimPeriodoSeguinte(fim);
  return _medicoes
    .filter(m => { const d = dataRegistroMedicao(m); return d && d > fim && d <= ate; })
    .sort((a, b) => dataRegistroMedicao(a) - dataRegistroMedicao(b));
}
// Pendentes = documentos não fechados + o período mais recente se ainda não
// tiver documento (a função diária cria o documento, mas a tela não espera).
function balancosPendentes() {
  const porId = new Map(_balancos.map(b => [b.id, b]));
  const ult = ultimoFimPeriodo(new Date());
  if (ult >= INICIO_BALANCOS && !porId.has(isoDe(ult))) {
    porId.set(isoDe(ult), { id: isoDe(ult), periodoIni: isoDe(inicioDoPeriodo(ult)), periodoFim: isoDe(ult), status: "pendente" });
  }
  return [...porId.values()].filter(b => b.status !== "fechado").sort((a, b) => a.id.localeCompare(b.id));
}

function renderBalancosPeriodo() {
  const pend = balancosPendentes();
  const fechados = _balancos.filter(b => b.status === "fechado").sort((a, b) => b.id.localeCompare(a.id)).slice(0, 6);
  const linhaPend = b => {
    const ini = deIso(b.periodoIni), fim = deIso(b.periodoFim);
    const meds = medicoesDoPeriodo(ini, fim);
    const medTxt = meds.length
      ? `<span class="bp-ok">✓ Medição: ${meds.map(m => escHtml(m.nome)).join(", ")}</span>`
      : `<span class="bp-falta">⚠ Falta registrar a medição (a partir de ${dmy(new Date(fim.getFullYear(), fim.getMonth(), fim.getDate() + 1))})</span>`;
    return `<div class="bp-item">
      <div><b>${dmy(ini)} a ${dmy(fim)}</b><br>${medTxt}</div>
      <button class="bp-btn${meds.length ? "" : " sem-med"}" onclick="fecharBalanco('${b.id}')">${meds.length ? "Fechar balanço" : "Fechar sem medição"}</button>
    </div>`;
  };
  const linhaFech = b => `<div class="bal-linha" onclick="toggleDetalhe('bf-${b.id}')">
      <span class="bal-label">${dmy(deIso(b.periodoIni))} a ${dmy(deIso(b.periodoFim))}</span>
      <span class="bal-valor ${b.foto && b.foto.patrimonioLiquido >= 0 ? "positivo" : "negativo"}">${fmtMoeda(b.foto ? b.foto.patrimonioLiquido : 0)}</span>
    </div>
    <div class="bal-detalhe" id="detalhe-bf-${b.id}" style="display:none">${b.foto ? [
      linhaSimples("Caixa e Bancos", b.foto.caixaBancos),
      linhaSimples("Contas a Receber", b.foto.contasReceber),
      linhaSimples("Total do Ativo", b.foto.totalAtivo),
      linhaSimples("Contas a Pagar", b.foto.contasPagar),
      linhaSimples("A Pagar a Sócios", b.foto.totalSociosPagar),
      linhaSimples("Total do Passivo", b.foto.totalPassivo),
      linhaSimples("Medições: " + ((b.medicoes || []).map(m => m.nome).join(", ") || "nenhuma (fechado sem medição)"), (b.medicoes || []).reduce((s, m) => s + (Number(m.valor) || 0), 0)),
      `<div class="detalhe-vazio">Fechado em ${escHtml(b.fechadoEmTxt || "")}</div>`
    ].join("") : ""}</div>`;
  return `
    <div class="bal-secao-titulo">BALANÇOS QUINZENAIS</div>
    <div class="bal-card">
      ${pend.length ? pend.map(linhaPend).join("") : `<div class="detalhe-vazio">Nenhum balanço pendente.</div>`}
      ${fechados.length ? `<div class="bal-sep forte"></div><div class="bp-sub">Fechados (Patrimônio Líquido)</div>${fechados.map(linhaFech).join("")}` : ""}
    </div>`;
}

async function fecharBalanco(id) {
  const b = balancosPendentes().find(x => x.id === id);
  if (!b || !_fotoAtual) return;
  const ini = deIso(b.periodoIni), fim = deIso(b.periodoFim);
  const meds = medicoesDoPeriodo(ini, fim);
  const per = `${dmy(ini)} a ${dmy(fim)}`;
  if (!meds.length) {
    const pin = prompt(`Nenhuma medição registrada depois de ${dmy(fim)} pra este período (${per}).\n\nPra fechar o balanço mesmo assim, digite o PIN completo:`);
    if (pin === null) return;
    if (pin.trim() !== PIN_COMPLETO) { alert("PIN incorreto."); return; }
  } else if (!confirm(`Fechar o balanço de ${per}?\n\nMedição: ${meds.map(m => m.nome).join(", ")}\nPatrimônio Líquido agora: ${fmtMoeda(_fotoAtual.patrimonioLiquido)}`)) return;
  try {
    await db.collection("balancos").doc(id).set({
      periodoIni: b.periodoIni, periodoFim: b.periodoFim, status: "fechado",
      foto: _fotoAtual,
      medicoes: meds.map(m => ({ id: m.id, nome: m.nome || "", data: m.data || "", valor: Number(m.valor) || 0 })),
      semMedicao: !meds.length,
      fechadoEm: firebase.firestore.FieldValue.serverTimestamp(),
      fechadoEmTxt: new Date().toLocaleString("pt-BR")
    }, { merge: true });
    alert(`Balanço de ${per} fechado.`);
    carregar();
  } catch (e) {
    console.error(e);
    alert("Erro ao fechar o balanço: " + e.message);
  }
}

carregar();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" })
    .then(reg => reg.update()).catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => window.location.reload());
}
