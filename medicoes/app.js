const firebaseConfig = {
  apiKey: "AIzaSyBaqROPsywPgtKjQU7cs1ke1WaqDFhWwn0",
  authDomain: "sistema-gw-36566.firebaseapp.com",
  projectId: "sistema-gw-36566",
  storageBucket: "sistema-gw-36566.firebasestorage.app",
  messagingSenderId: "472820177992",
  appId: "1:472820177992:web:2e1b98c9f6ac3a823d0c7d"
};

const VERSAO = "4.1";
document.getElementById("versao-app").textContent = "v" + VERSAO;

firebase.initializeApp(firebaseConfig);
const db  = firebase.firestore();
const col = db.collection("medicoes");
const colReceber = db.collection("contasReceber");
const extrairMedicoesFn = firebase.functions().httpsCallable("extrairMedicoes");
const storage = firebase.storage();

let currentImagemUrl = null;

async function uploadImagemMedicao(blob, tipo = "image/jpeg") {
  const ext = tipo === "application/pdf" ? "pdf" : "jpg";
  const ref = storage.ref(`medicoes/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`);
  await ref.put(blob, { contentType: tipo });
  return await ref.getDownloadURL();
}

// PDF do boletim (pedido do João, 2026-12-22): vai inteiro pra IA, que lê o
// texto do arquivo — mais preciso que a foto. Limite de 7 MB por causa do
// tamanho máximo de uma chamada de Function (o base64 cresce ~33%).
function lerPdfBase64(file) {
  return new Promise((resolve, reject) => {
    if (file.size > 7 * 1024 * 1024) { reject(new Error("PDF maior que 7 MB.")); return; }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("Não foi possível ler o PDF."));
    reader.readAsDataURL(file);
  });
}

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtMoeda(v) {
  v = v || 0;
  const sinal = v < 0 ? "- " : "";
  return sinal + "R$ " + Math.abs(v).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

function fmtQtd(v) {
  if (!v) return "0";
  return v % 1 === 0 ? String(v) : v.toFixed(2).replace(".", ",");
}

function ehTratamento(m) {
  if ((m.itens || []).some(it => it.apartamento === "1.0")) return true;
  return /^bmt/i.test(m.nome || "");
}

function parseMoeda(s) {
  const v = parseFloat(String(s).replace(/[^\d,.-]/g, "").replace(",", "."));
  return isNaN(v) ? 0 : v;
}

function hoje() {
  const d = new Date();
  return [
    String(d.getDate()).padStart(2, "0"),
    String(d.getMonth() + 1).padStart(2, "0"),
    d.getFullYear()
  ].join("/");
}

// Mês de referência (pedido do João, 2026-12-16): mês a que a medição se
// refere, gravado como "AAAA-MM" em mesReferencia. A DRE usa esse campo pra
// pôr a receita no mês certo; medições antigas sem o campo seguem pela data.
function mesDaData(dataStr) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(dataStr || "").trim());
  return m ? `${m[3]}-${m[2]}` : "";
}
function fmtMesRef(v) {
  const m = /^(\d{4})-(\d{2})$/.exec(v || "");
  if (!m) return "";
  const nomes = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
  return `${nomes[+m[2] - 1]}/${m[1]}`;
}

let docsCache = {};

function render(docs) {
  const lista = document.getElementById("lista");
  docsCache = {};

  let totalMedido = 0, totalBmt = 0;
  docs.forEach(doc => {
    const m = doc.data();
    docsCache[doc.id] = m;
    if (ehTratamento(m)) totalBmt += m.valor || 0;
    else totalMedido += m.valor || 0;
  });
  document.getElementById("tot-medido").textContent = fmtMoeda(totalMedido);
  document.getElementById("tot-bmt").textContent = fmtMoeda(totalBmt);
  document.getElementById("tot-geral").textContent = fmtMoeda(totalMedido + totalBmt);

  if (docs.length === 0) {
    lista.innerHTML = '<p class="empty">Nenhuma medição cadastrada.</p>';
    return;
  }

  lista.innerHTML = docs.map(doc => {
    const m = doc.data();
    const trat = ehTratamento(m);
    return `
      <div class="card" onclick="abrirDetalhe('${doc.id}')">
        <div class="card-acoes">
          <button class="btn-del" onclick="event.stopPropagation(); excluirMedicao('${doc.id}')" title="Excluir">✕</button>
        </div>
        <div class="card-top">
          <div class="card-desc">${escHtml(m.nome || "(sem nome)")}</div>
          <div class="card-valor${trat ? " trat" : ""}">${fmtMoeda(m.valorNotaFiscal)}</div>
        </div>
        <div class="card-meta">
          <span>${escHtml(m.data)}</span>
          ${m.mesReferencia ? `<span class="card-mesref">Ref. ${fmtMesRef(m.mesReferencia)}</span>` : ""}
          <span>Medido: ${fmtMoeda(m.valor)}</span>
          ${m.descontos ? `<span class="card-valor negativo card-meta-desconto">- ${fmtMoeda(m.descontos)}</span>` : ""}
        </div>
      </div>`;
  }).join("");
}

function excluirMedicao(id) {
  const m = docsCache[id];
  if (!m) return;
  const senha = prompt("EXCLUIR MEDIÇÃO?\n\n" + (m.nome || "(sem nome)") + "\n\nDigite a senha:");
  if (senha === null) return;
  if (senha !== "6535") { alert("Senha incorreta."); return; }
  col.doc(id).delete();
}

col.orderBy("criadoEm", "desc").onSnapshot(snap => {
  render(snap.docs);
}, err => {
  console.error(err);
  document.getElementById("lista").innerHTML =
    '<p class="empty">Erro ao conectar. Verifique sua internet.</p>';
});

// ---------- Importação por foto ----------

function abrirSeletorFoto() {
  document.getElementById("input-foto").click();
}

// Redimensiona a foto uma única vez e reaproveita o resultado tanto para a IA
// (base64) quanto para o Storage (blob) — evita enviar a foto original de
// câmera (facilmente 5-8MB) pela rede móvel, que costumava falhar com
// "storage/unknown" em conexões instáveis.
function redimensionarImagem(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const MAX = 1600;
        let { width, height } = img;
        if (width > MAX || height > MAX) {
          if (width > height) { height = Math.round(height * MAX / width); width = MAX; }
          else { width = Math.round(width * MAX / height); height = MAX; }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        canvas.toBlob(blob => {
          if (!blob) { reject(new Error("Não foi possível processar a imagem.")); return; }
          resolve({ base64: canvas.toDataURL("image/jpeg", 0.85).split(",")[1], blob });
        }, "image/jpeg", 0.85);
      };
      img.onerror = () => reject(new Error("Não foi possível ler a imagem."));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
    reader.readAsDataURL(file);
  });
}

function mostrarLoading(mostrar) {
  document.getElementById("overlay-loading").style.display = mostrar ? "flex" : "none";
}

document.getElementById("input-foto").addEventListener("change", async function() {
  const file = this.files[0];
  this.value = "";
  if (!file) return;

  mostrarLoading(true);
  try {
    const ehPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
    let imagemUrl, resp;
    if (ehPdf) {
      const pdfBase64 = await lerPdfBase64(file);
      [imagemUrl, resp] = await Promise.all([
        uploadImagemMedicao(file, "application/pdf"),
        extrairMedicoesFn({ imageBase64: pdfBase64, mimeType: "application/pdf" })
      ]);
    } else {
      const { base64: imageBase64, blob } = await redimensionarImagem(file);
      [imagemUrl, resp] = await Promise.all([
        uploadImagemMedicao(blob),
        extrairMedicoesFn({ imageBase64, mimeType: "image/jpeg" })
      ]);
    }
    currentImagemUrl = imagemUrl;
    const dados = resp.data || {};
    if (!dados.itens || dados.itens.length === 0) {
      alert("Não foi possível identificar itens no arquivo. Adicione manualmente na tela a seguir.");
    }
    abrirRevisao(dados);
  } catch (err) {
    console.error(err);
    alert("Erro ao processar o arquivo: " + (err.message || err));
    currentImagemUrl = null;
  } finally {
    mostrarLoading(false);
  }
});

// ---------- Tela de revisão (nova medição) ----------

let itensRevisao = [];

function abrirRevisao(dados) {
  itensRevisao = (dados.itens && dados.itens.length > 0)
    ? dados.itens.map(it => ({ apartamento: it.apartamento || "", servico: it.servico || "", quantidade: it.quantidade || 0, valor: it.valor || 0 }))
    : [{ apartamento: "", servico: "", quantidade: 0, valor: 0 }];

  document.getElementById("rv-nome").value = "";
  document.getElementById("rv-data").value = hoje();
  document.getElementById("rv-mesref").value = mesDaData(hoje());
  document.getElementById("rv-valor").value = (dados.total || 0).toFixed(2).replace(".", ",");
  document.getElementById("rv-descontos").value = (dados.descontos || 0).toFixed(2).replace(".", ",");
  document.getElementById("rv-notafiscal").value = (dados.aPagar || 0).toFixed(2).replace(".", ",");

  renderRevisao();
  document.getElementById("overlay-revisao").style.display = "flex";
}

function renderRevisao() {
  const cont = document.getElementById("revisao-lista");
  cont.innerHTML = itensRevisao.map((it, i) => `
    <div class="revisao-linha">
      <button type="button" class="btn-del-linha" onclick="removerLinhaRevisao(${i})" title="Remover">✕</button>
      <div class="revisao-campos">
        <div>
          <label>Item</label>
          <input type="text" value="${escHtml(it.apartamento)}" oninput="itensRevisao[${i}].apartamento = this.value" />
        </div>
        <div>
          <label>Serviço</label>
          <input type="text" value="${escHtml(it.servico)}" oninput="itensRevisao[${i}].servico = this.value" />
        </div>
        <div style="display:flex;gap:8px">
          <div style="flex:1">
            <label>Qtd</label>
            <input type="text" inputmode="decimal" value="${fmtQtd(it.quantidade || 0)}" oninput="itensRevisao[${i}].quantidade = parseMoeda(this.value)" />
          </div>
          <div style="flex:2">
            <label>Valor (R$)</label>
            <input type="text" inputmode="decimal" value="${(it.valor || 0).toFixed(2).replace(".", ",")}" oninput="itensRevisao[${i}].valor = parseMoeda(this.value)" />
          </div>
        </div>
      </div>
    </div>`).join("");
}

function adicionarLinhaRevisao() {
  itensRevisao.push({ apartamento: "", servico: "", quantidade: 0, valor: 0 });
  renderRevisao();
}

function removerLinhaRevisao(i) {
  itensRevisao.splice(i, 1);
  if (itensRevisao.length === 0) itensRevisao.push({ apartamento: "", servico: "", quantidade: 0, valor: 0 });
  renderRevisao();
}

function cancelarRevisao() {
  itensRevisao = [];
  currentImagemUrl = null;
  document.getElementById("overlay-revisao").style.display = "none";
}

// Data de vencimento da NF fica sempre no dia quinzenal mais próximo (15 ou
// 30) a partir da data do registro — ex: registrado dia 03 -> vence dia 15;
// registrado dia 20 -> vence dia 30; registrado dia 31 -> vence dia 15 do
// mês seguinte (não existe dia 30 depois do dia 31 no mesmo mês).
function proximoDiaQuinzenal(dataStr) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec((dataStr || "").trim());
  if (!m) return dataStr;
  const dia = parseInt(m[1], 10);
  let mes = parseInt(m[2], 10);
  let ano = parseInt(m[3].length === 2 ? "20" + m[3] : m[3], 10);
  let diaAlvo;
  if (dia <= 15) {
    diaAlvo = 15;
  } else if (dia <= 30) {
    diaAlvo = 30;
  } else {
    diaAlvo = 15;
    mes += 1;
    if (mes > 12) { mes = 1; ano += 1; }
  }
  return `${String(diaAlvo).padStart(2, "0")}/${String(mes).padStart(2, "0")}/${ano}`;
}

// A Paradigma só libera a retenção de garantia bem mais adiante — enquanto
// não tem uma data real prevista, fica com essa data fixa (o João pediu
// especificamente esse valor, não é um cálculo). Atualizado em 2026-09-11
// de 30/06/2027 para 31/12/2027 (a pedido do João).
const DATA_RETENCAO_PARADIGMA = "31/12/2027";

function salvarRevisao() {
  const nome = document.getElementById("rv-nome").value.trim();
  const data = document.getElementById("rv-data").value.trim();

  if (!nome) {
    alert("Informe o nome da medição.");
    return;
  }
  if (!data) {
    alert("Informe a data.");
    return;
  }
  const mesReferencia = document.getElementById("rv-mesref").value;
  if (!/^\d{4}-\d{2}$/.test(mesReferencia)) {
    alert("Informe o mês de referência.");
    return;
  }

  const itens = itensRevisao
    .filter(it => it.servico.trim())
    .map(it => ({
      apartamento: it.apartamento.trim(),
      servico: it.servico.trim(),
      quantidade: it.quantidade || 0,
      valor: it.valor
    }));

  const valorNotaFiscal = parseMoeda(document.getElementById("rv-notafiscal").value);
  // Boletins de Tratamento de Superfície (nome começa com "Bmt") não têm
  // retenção da Paradigma — mesmo critério já usado em functions/index.js
  // (ehBmt) pra separar esse tipo de boletim do resto.
  const semRetencao = /^bmt/i.test(nome);

  col.add({
    nome,
    data,
    mesReferencia,
    valor: parseMoeda(document.getElementById("rv-valor").value),
    descontos: parseMoeda(document.getElementById("rv-descontos").value),
    valorNotaFiscal,
    semRetencao,
    itens,
    imagemUrl: currentImagemUrl || null,
    criadoEm: firebase.firestore.FieldValue.serverTimestamp()
  });

  // Toda medição nova gera automaticamente a conta a receber correspondente
  // (95% do Valor da NF — os outros 5% ficam retidos, mesma regra mostrada
  // no detalhe da medição) E, junto, uma segunda conta a receber só com os
  // 5% retidos pela Paradigma (com o número do BM na descrição), pra esse
  // valor não ficar esquecido sem nenhum registro em lugar nenhum. O valor
  // da retenção é a NF menos o valor líquido já arredondado (não 5% batido
  // à parte), pra os dois somados baterem exatamente com o valor da NF.
  // Vencimento da conta do BM: dia quinzenal (15/30) mais próximo a partir
  // da data do registro. Vencimento da retenção: sempre a data fixa da
  // Paradigma (não calculada — não tem previsão real de liberação ainda).
  // Bmt (semRetencao): a NF inteira vai pro "Medição", sem segunda conta de
  // retenção nenhuma. Só no registro de medição nova, não em edição de uma
  // já existente, pra não duplicar o lançamento.
  if (valorNotaFiscal > 0) {
    const valorLiquido  = semRetencao ? valorNotaFiscal : Math.round(valorNotaFiscal * 0.95 * 100) / 100;
    const valorRetencao = semRetencao ? 0 : Math.round((valorNotaFiscal - valorLiquido) * 100) / 100;

    colReceber.add({
      data: proximoDiaQuinzenal(data),
      descricao: `Medição ${nome}`,
      valor: valorLiquido,
      status: "aberto",
      criadoEm: firebase.firestore.FieldValue.serverTimestamp()
    });

    if (valorRetencao > 0) {
      colReceber.add({
        data: DATA_RETENCAO_PARADIGMA,
        descricao: `Retenção 5% Paradigma ${nome}`,
        valor: valorRetencao,
        status: "aberto",
        criadoEm: firebase.firestore.FieldValue.serverTimestamp()
      });
    }
  }

  itensRevisao = [];
  currentImagemUrl = null;
  document.getElementById("overlay-revisao").style.display = "none";
}

// ---------- Tela de detalhes ----------

let detalheAtualId = null;

function abrirDetalhe(id) {
  const m = docsCache[id];
  if (!m) return;
  detalheAtualId = id;

  document.getElementById("dt-nome").value = m.nome || "";
  document.getElementById("dt-data").value = m.data || "";
  document.getElementById("dt-valor").value = (m.valor || 0).toFixed(2).replace(".", ",");
  document.getElementById("dt-descontos").value = (m.descontos || 0).toFixed(2).replace(".", ",");
  document.getElementById("dt-notafiscal").value = (m.valorNotaFiscal || 0).toFixed(2).replace(".", ",");
  document.getElementById("dt-mesref").value = m.mesReferencia || "";

  // Apenas romaneios até o atual (inclusive), por ordem cronológica
  const currentTs = m.criadoEm ? m.criadoEm.toMillis() : 0;
  const docsAte = Object.values(docsCache).filter(d => {
    const ts = d.criadoEm ? d.criadoEm.toMillis() : 0;
    return ts <= currentTs;
  });

  // Valores computados — em cima do Valor da NF (valorNotaFiscal), não do
  // Medido bruto: quando há desconto, os dois divergem, e é sobre a NF que
  // a retenção de 5% e o A Receber realmente incidem. "semRetencao" é uma
  // exceção pontual (ex: Bm01, que não teve retenção aplicada de verdade) —
  // quando marcada, a NF inteira vai pro A Receber e não entra na
  // retenção nem na acumulada.
  const valorNF = m.valorNotaFiscal || 0;
  const retencao = m.semRetencao ? 0 : valorNF * 0.05;
  const aReceber = m.semRetencao ? valorNF : valorNF * 0.95;
  const retencaoAcum = docsAte.reduce((s, d) => s + (d.semRetencao ? 0 : (d.valorNotaFiscal || 0) * 0.05), 0);
  // Comissão Pedro: 3% sobre (Valor Medido - Retenção) — correção do João,
  // 2026-10-22: é sobre o Medido (bruto, antes dos descontos), não sobre o
  // valor líquido da NF (aReceber) como foi implementado antes. Não é salvo
  // no documento, calculado na hora igual à retenção, pra nunca ficar
  // desatualizado se o valor for editado depois.
  const comissaoPedro = ((m.valor || 0) - retencao) * 0.03;

  document.getElementById("dt-info-grid").innerHTML = `
    <div class="dt-info-item">
      <span class="dt-info-label">A Receber</span>
      <span class="dt-info-valor">${fmtMoeda(aReceber)}</span>
    </div>
    <div class="dt-info-item">
      <span class="dt-info-label">Retenção (5%)</span>
      <span class="dt-info-valor dt-info-ret">${fmtMoeda(retencao)}</span>
    </div>
    <div class="dt-info-item">
      <span class="dt-info-label">Ret. Acumulada</span>
      <span class="dt-info-valor dt-info-ret">${fmtMoeda(retencaoAcum)}</span>
    </div>
    <div class="dt-info-item">
      <span class="dt-info-label">Comissão Pedro (3%)</span>
      <span class="dt-info-valor">${fmtMoeda(comissaoPedro)}</span>
    </div>`;

  // Qtd acumulada por item — só romaneios até o atual
  const qtdAcumMap = {};
  docsAte.forEach(d => {
    (d.itens || []).forEach(it => {
      if (it.apartamento && it.quantidade) {
        qtdAcumMap[it.apartamento] = (qtdAcumMap[it.apartamento] || 0) + (it.quantidade || 0);
      }
    });
  });

  const itens = m.itens || [];
  const cont = document.getElementById("detalhe-itens");
  cont.innerHTML = itens.length > 0
    ? itens.map(it => {
        const negativo = (it.valor || 0) < 0;
        const badge = it.apartamento ? `<span class="card-item-badge">${escHtml(it.apartamento)}</span>` : "";
        const qtd = it.quantidade || 0;
        const qtdAcum = qtdAcumMap[it.apartamento] || 0;
        const mostraQtd = qtd > 0 || qtdAcum > 0;
        return `
          <div class="detalhe-item">
            <div class="detalhe-item-info">
              <span>${badge}${escHtml(it.servico)}</span>
              ${mostraQtd ? `<span class="detalhe-item-qtd">Qtd: ${fmtQtd(qtd)} · Acum: ${fmtQtd(qtdAcum)}</span>` : ""}
            </div>
            <span class="detalhe-item-valor${negativo ? " negativo" : ""}">${fmtMoeda(it.valor)}</span>
          </div>`;
      }).join("")
    : '<p class="revisao-sub">Nenhum item.</p>';

  const btnVerFoto = document.getElementById("btn-ver-foto");
  btnVerFoto.style.display = m.imagemUrl ? "block" : "none";
  btnVerFoto.onclick = () => window.open(m.imagemUrl, "_blank");

  document.getElementById("overlay-detalhe").style.display = "flex";
}

function fecharDetalhe() {
  detalheAtualId = null;
  document.getElementById("overlay-detalhe").style.display = "none";
}

function salvarDetalhe() {
  if (!detalheAtualId) return;

  const nome = document.getElementById("dt-nome").value.trim();
  const data = document.getElementById("dt-data").value.trim();

  if (!nome || !data) {
    alert("Informe nome e data.");
    return;
  }
  const mesReferencia = document.getElementById("dt-mesref").value;
  if (!/^\d{4}-\d{2}$/.test(mesReferencia)) {
    alert("Informe o mês de referência.");
    return;
  }

  const senha = prompt("ALTERAR MEDIÇÃO?\n\n" + nome + "\n\nDigite a senha:");
  if (senha === null) return;
  if (senha !== "6535") { alert("Senha incorreta."); return; }

  col.doc(detalheAtualId).update({
    nome,
    data,
    mesReferencia,
    valor: parseMoeda(document.getElementById("dt-valor").value),
    descontos: parseMoeda(document.getElementById("dt-descontos").value),
    valorNotaFiscal: parseMoeda(document.getElementById("dt-notafiscal").value)
  });

  fecharDetalhe();
}

function excluirMedicaoAtual() {
  if (!detalheAtualId) return;
  const m = docsCache[detalheAtualId];
  const senha = prompt("EXCLUIR MEDIÇÃO?\n\n" + (m.nome || "(sem nome)") + "\n\nDigite a senha:");
  if (senha === null) return;
  if (senha !== "6535") { alert("Senha incorreta."); return; }
  col.doc(detalheAtualId).delete();
  fecharDetalhe();
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js");
}
