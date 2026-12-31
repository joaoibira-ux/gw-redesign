const firebaseConfig = {
  apiKey: "AIzaSyBaqROPsywPgtKjQU7cs1ke1WaqDFhWwn0",
  authDomain: "sistema-gw-36566.firebaseapp.com",
  projectId: "sistema-gw-36566",
  storageBucket: "sistema-gw-36566.firebasestorage.app",
  messagingSenderId: "472820177992",
  appId: "1:472820177992:web:2e1b98c9f6ac3a823d0c7d"
};

firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();

const VERSAO = "5.74";
const VALOR_HORA_PINTOR = 10.94;

// Limites de ajudante/pintor por diária no mesmo dia (Configurações) — o
// valor só protege quem tenta INSERIR um dia novo além do limite; dias já
// gravados antes do limite existir/mudar nunca são removidos automaticamente.
let _cfgGeral = { limiteAjudantesDiaria: 2, limitePintoresDiaria: 2, valorServicoEncarregado: 5, folhaBloqueada: false };
db.collection('configuracoes').doc('geral').onSnapshot(snap => {
  if (snap.exists) _cfgGeral = { ..._cfgGeral, ...snap.data() };
});

// Bloqueio temporário de edição (pedido do João, 2026-10-16: "ninguém altera
// nada na folha até eu revisar tudo") — liga/desliga em
// configuracoes/geral.folhaBloqueada. PIN completo nunca é bloqueado (é
// quem liga o bloqueio e continua ajustando enquanto revisa).
function folhaBloqueadaParaEdicao() {
  if (_cfgGeral.folhaBloqueada !== true) return false;
  if (sessionStorage.getItem('gw_auth') === 'completo') return false;
  alert('A Folha está temporariamente bloqueada para revisão. Tente novamente mais tarde.');
  return true;
}
document.querySelector("header span").textContent = `Folha de Pagamento da Produção v${VERSAO}`;

// Acesso à Folha: só PIN 2248 (modo completo) e 1176 — pedido do João,
// 2026-11-02. Sessão de "computador confiável" antiga em modo cadastro não
// guarda o PIN: nesse caso pede na hora.
(function checarAcessoFolha() {
  if (sessionStorage.getItem('gw_auth') === 'completo') return;
  let pin = sessionStorage.getItem('gw_pin') || '';
  if (pin === '1176' || pin === '2248') return;
  if (!pin && sessionStorage.getItem('gw_auth') === 'cadastro') {
    const p = prompt('Digite seu PIN para abrir a Folha:');
    if (p && (p.trim() === '1176' || p.trim() === '2248')) { sessionStorage.setItem('gw_pin', p.trim()); return; }
  }
  alert('Acesso não autorizado.');
  window.location.href = 'https://sistema.gwrevestimentos.com.br/';
})();

// ── Loading overlay ───────────────────────────────────────────
const _loMsgs = [
  'Buscando dados atualizados...',
  'Verificando serviços em andamento...',
  'Sincronizando funcionários...',
  'Conectando ao servidor...',
  'Pode demorar em redes lentas...',
  'Ainda carregando, aguarde...'
];
let _loIdx = 0, _loTimer = setInterval(() => {
  _loIdx = (_loIdx + 1) % _loMsgs.length;
  const el = document.getElementById('lo-msg');
  if (!el) { clearInterval(_loTimer); return; }
  el.style.opacity = '0';
  setTimeout(() => { if (el) { el.textContent = _loMsgs[_loIdx]; el.style.opacity = '1'; } }, 300);
}, 3000);

// Se demorar demais, oferece um botão para recarregar (2ª carga costuma ser bem mais rápida)
let _loBtnTimer = setTimeout(() => {
  const btn = document.getElementById('lo-reload');
  if (btn) btn.style.display = 'inline-block';
}, 7000);

function esconderLoading() {
  clearInterval(_loTimer);
  clearTimeout(_loBtnTimer);
  const lo = document.getElementById('lo');
  if (!lo) return;
  lo.style.opacity = '0';
  setTimeout(() => { if (lo.parentNode) lo.parentNode.removeChild(lo); }, 420);
}

// ── Estado ─────────────────────────────────────────────────
let entradas             = [];
let funcionarioAtual     = null;
let servicosSelecionados = new Map();
let locaisCache          = {};
let servicosCache        = [];
let locaisData           = [];
let folhaAbertaId        = null;
let encarregadoCache     = null;
let _pendingClick        = null; // serviço clicado antes de ter funcionário

// Itens 1.5 a 1.8 do catálogo de Serviços (Textura Paredes Wc/Cozinha,
// Pintura do Teto Texturado, Pintura Demão 1, Pintura Demão 2) — pedido do
// João (2026-09-17): são sempre feitos juntos pelo mesmo Pintor na mesma
// visita, então marcar/desmarcar um no mapa da Folha já marca/desmarca os
// outros 3 automaticamente (quando existirem e estiverem "pendente" nesse
// local — os que já estiverem concluídos ou já na folha não são mexidos).
// 1.5 (Textura Paredes WC e Cozinha) saiu do grupo e marca sozinho —
// pedido do João, 2026-11-05.
const GRUPO_ACABAMENTO_IDS = new Set([
  'f8y9YD15Cc0A6sPXEDR5', // 1.6 Pintura do Teto Texturado
  'y7X626h09PkythNFbKxX', // 1.7 Pintura Demão 1
  'M5CVZ7HsvSXfYcDfuE7j', // 1.8 Pintura Demão 2
]);

// Pedido do João (2026-11-02): o 1.4 (Emassamento) marca sozinho sempre.
// O 1.1 (Gesso) marca sozinho até 03/11; a partir de quarta, 04/11, marcar o
// 1.1 marca o 1.4 junto (só nessa direção — o 1.4 nunca puxa o 1.1).
const ID_GESSO = 'iI7Z0N048ckFrLaYvTN8';
const ID_EMASSAMENTO = 'VzCl35HCooNTUsASsp7x';
const GESSO_PUXA_EMASSAMENTO_A_PARTIR = new Date(2026, 10, 4);

function gruposMarcacaoConjunta() {
  return [GRUPO_ACABAMENTO_IDS];
}

// Mesma trava de locais/app.js (pedido do João, 2026-10-13) — etapas finais
// de acabamento exigem a senha 6535 pra marcar como feito. Achado ao vivo,
// 2026-10-16: só tinha sido aplicada em locais/app.js (tela "Locais"); a
// aba "Mapa" AQUI dentro da Folha é um segundo caminho que marca esses
// mesmos serviços (onServicoClick → salvarFolha, vai direto pra
// "em_pagamento") sem passar por locais/app.js nenhuma — furo real, uma
// marcação desse tipo passou batida sem senha.
function servicoExigeSenhaRegistro(nome) {
  const n = (nome || "").toLowerCase();
  return /dem[aã]o/.test(n)
    || n.includes("textura")
    || (n.includes("pintura") && n.includes("teto"))
    || (n.includes("revis") && n.includes("final"));
}

// Marca/desmarca um serviço em servicosSelecionados e atualiza o visual da
// célula correspondente — mesma ação que antes ficava repetida em
// onServicoClick e _aplicarPendingClick, agora compartilhada pra dar pra
// aplicar tanto no serviço clicado quanto nos "irmãos" do grupo 1.5-1.8.
function _marcarServico(local, servico, localid, svidx, marcando) {
  const key = `${localid}::${svidx}`;
  if (marcando) servicosSelecionados.set(key, { local, servico });
  else servicosSelecionados.delete(key);
  const el = document.querySelector(`.apt-serv[data-localid="${localid}"][data-svidx="${svidx}"]`);
  if (el) el.classList.toggle('selecionado', marcando);
}

// Serviços do grupo 1.5-1.8 no MESMO local que o clicado, ainda pendentes
// (exclui o próprio serviço clicado) — retorna [] se o clicado não é do
// grupo, ou se não houver mais nenhum outro elegível nesse local.
// Serviço do catálogo marcado como bloqueado no app Serviços (só o PIN 2248
// mexe nisso) não pode ser apontado no mapa — pedido do João, 2026-10-23.
// Sem o campo (serviços antigos) conta como liberado.
// Nos grupos que marcam junto (1.1+1.4, 1.5-1.8), um bloqueado bloqueia o
// grupo inteiro (pedido do João, 2026-10-23).
function _liberadoNoCatalogo(servicoId) {
  const c = servicosCache.find(d => d.id === servicoId);
  return !c || c.liberadoFolha !== false;
}

function servicoLiberadoFolha(servicoId) {
  const grupo = gruposMarcacaoConjunta().find(g => g.has(servicoId));
  return (grupo ? [...grupo] : [servicoId]).every(_liberadoNoCatalogo);
}

function _servicosIrmaosDoGrupo(local, servicoClicado) {
  let grupo = gruposMarcacaoConjunta().find(g => g.has(servicoClicado.id));
  // 1.1 puxa o 1.4 a partir de 04/11 (direção única).
  // Pode ser desligado em configuracoes/geral.gessoPuxaEmassamento = false
  // (pedido do João, 2026-11-05: marcar gesso sozinho pra organizar a folha
  // de fim de outubro).
  if (!grupo && servicoClicado.id === ID_GESSO && new Date() >= GESSO_PUXA_EMASSAMENTO_A_PARTIR && _cfgGeral.gessoPuxaEmassamento !== false) {
    grupo = new Set([ID_GESSO, ID_EMASSAMENTO]);
  }
  if (!grupo) return [];
  const ordenados = [...(local.servicos || [])].sort((a, b) => ordemServico(a.nome) - ordemServico(b.nome));
  const irmaos = [];
  ordenados.forEach((s, idx) => {
    if (s === servicoClicado) return;
    if (!grupo.has(s.id)) return;
    if (!servicoLiberadoFolha(s.id)) return;
    if (s.status !== 'pendente') return;
    irmaos.push({ servico: s, svidx: idx });
  });
  return irmaos;
}

// Flags para o link #relatorio — aguarda as 3 fontes de dados
const _isRelatorioLink    = window.location.hash === '#relatorio';
let _locaisCarregado      = false;
let _diariasCarregado     = false;
let _funcionariosCarregado = false;
let _relatorioMostrado    = false;
let _servicosCarregado    = false;

function _tentarRelatorio() {
  if (!_isRelatorioLink || _relatorioMostrado) return;
  if (!_locaisCarregado || !_diariasCarregado || !_funcionariosCarregado) return;
  _relatorioMostrado = true;
  verRelatorio();
}

// ── Navegação ──────────────────────────────────────────────
function mostrarView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('ativa'));
  document.getElementById(id).classList.add('ativa');
  if (id === 'view-funcionarios') renderFuncionarios();
}

// ── Utilitários ────────────────────────────────────────────
function escHtml(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

function ordemServico(nome) {
  const n = (nome || "").toLowerCase();
  if (n.includes("tratamento"))                          return 0;
  if (n.includes("pasta"))                               return 1;
  if (n.includes("emassamento") || n.includes("massa"))  return 2;
  if (n.includes("textura"))                             return 3;
  return 99;
}

// Bug real encontrado em 2026-09-17 (João: "só aparece em alguns" no
// grupo 1.5-1.8): "Textura Predes Wc e Cozinha" (1.5) e "Pintuta do Teto
// Texturado" (1.6) caíam os dois em "Textura" (sem diferenciar WC), e
// "Pintura Demao 1"/"Pintura Demao 2" (1.7/1.8) eram cortados em 10
// caracteres e viravam os dois "Pintura De" — o número (1/2) ficava de
// fora do corte. Com dois pares de células mostrando o mesmo texto, não
// dava pra confirmar visualmente se os 4 do grupo realmente marcaram
// juntos (a seleção em si já funcionava certo, é só a exibição que
// escondia isso).
function nomeAbrev(nome) {
  const n = (nome || "").toLowerCase();
  if (n.includes("tratamento")) return "Tratamento";
  if (n.includes("pasta"))      return "Gesso";
  if (n.includes("emassamento") || n.includes("massa")) return "Massa";
  if (/pint\w*\s+(do\s+)?teto/.test(n)) return "Pintura Teto";
  if (n.includes("textura") && n.includes("wc")) return "Textura WC";
  if (n.includes("textura"))    return "Textura";
  const demao = n.match(/dem[aã]o\s*(\d+)/);
  if (demao) return "Demão " + demao[1];
  if (n.includes("revis")) return "Revisão";
  return (nome || "").substring(0, 10);
}

// Nome a exibir nos quadrados do Mapa: usa "Nome no Mapa" cadastrado em
// Serviços (quando definido), senão cai na abreviação automática
function nomeMapaServico(s) {
  const disp = servicosCache.find(d => d.id === s.id);
  return disp && disp.nomeMapa ? disp.nomeMapa : nomeAbrev(s.nome);
}

// Mesmo critério do Mapa, a partir do id do serviço (estável) ou, sem id, do
// nome completo. Achado real, 2026-11-07: o nome gravado no mapa é cópia
// congelada ("Pintuta do Teto Texturado", com erro) e não achava o catálogo
// — aparecia como "Textura" na folha do Geryson.
function nomeExibicaoServico(nomeCompleto, servicoId) {
  const disp = (servicoId && servicosCache.find(d => d.id === servicoId))
            || servicosCache.find(d => d.nome === nomeCompleto);
  if (disp && disp.nomeMapa) return disp.nomeMapa;
  return nomeAbrev(disp ? disp.nome : nomeCompleto);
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

// id primeiro (achado real, 2026-09-17: mesmo bug já corrigido no caixa —
// o nome gravado no serviço pode estar desatualizado, seja por renomeação
// no catálogo ("Pintuta do Teto Texturado" virou "Pintura do Teto
// Texturado") seja por correção de preço; sem id, caía no fallback por
// categoria, que pode pegar o preço de outro serviço da mesma categoria).
// id é estável e não muda.
function getMdo(nomeServico, servicoId) {
  if (servicoId) {
    const porId = servicosCache.find(s => s.id === servicoId);
    if (porId) return porId.mdo || 0;
  }
  const exato = servicosCache.find(s => s.nome === nomeServico);
  if (exato) return exato.mdo || 0;
  const ordem = ordemServico(nomeServico);
  const match = servicosCache.find(s => ordemServico(s.nome) === ordem);
  return match ? (match.mdo || 0) : 0;
}

// valorManual: ajuste pontual gravado direto no item (locais/{id}.
// servicos[].valorManual) — substitui o cálculo do catálogo só pra essa
// ocorrência específica, sem mudar o preço do serviço pra ninguém mais.
// Mesmo mecanismo usado em caixa/relatorio.html. Pedido do João, 2026-10-03.
function calcValor(nomeServico, cargo, servicoId, valorManual) {
  if (valorManual != null) return Number(valorManual);
  const base        = getMdo(nomeServico, servicoId);
  const tratamento  = (nomeServico || '').toLowerCase().includes('tratamento');
  const pintor      = (cargo || '').toLowerCase().includes('pintor');
  return tratamento && pintor ? base + 10 : base;
}

// ── Coleção servicos ───────────────────────────────────────
db.collection('servicos').onSnapshot(snap => {
  servicosCache = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  render(locaisData);
  _servicosCarregado = true;
  tentarIniciarFolha();

  // Repreça a produção já adicionada à folha em aberto sempre que o
  // catálogo mudar — sem isso, o valor ficava congelado no momento do
  // clique e uma correção de preço no catálogo (comum nesta sessão) não
  // era refletida até o fechamento. Achado real, 2026-09-17: Leonardo
  // André ficou R$300 a menos no relatório porque 3 itens dele (Pintura
  // do Teto Texturado, Demão 1, Demão 2) ficaram travados no preço
  // antigo (30/50/50) depois de uma correção no catálogo pra 80/100/100.
  if (entradas.length) {
    let mudou = false;
    entradas = entradas.map(e => {
      if (!e.firestoreLocalId) return e; // diárias não usam catálogo
      const novoValor = calcValor(e.servico, e.funcionario.cargo, e.servicoId, e.valorManual);
      if (novoValor !== e.valor) mudou = true;
      return novoValor !== e.valor ? { ...e, valor: novoValor } : e;
    });
    if (mudou) {
      filtrarProducaoConflitanteComDiaria();
      filtrarDiariaConflitanteComProducaoPintor();
      if (document.getElementById('view-folha')?.classList.contains('ativa')) {
        renderizarFolha();
        atualizarHeader();
      }
      agendarSave();
    }
  }
});

// ── Encarregado ────────────────────────────────────────────
db.collection('funcionarios').onSnapshot(snap => {
  encarregadoCache = snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .find(f => f.ativo !== false && (f.cargo || '').toLowerCase().includes('encarregado')) || null;
  _funcionariosCarregado = true;
  _tentarRelatorio();
});

// ── Diaristas — mesma fonte que produção (onSnapshot em tempo real) ──────
let _diariasCache = [];

// Diária de sábado/domingo ganha um rótulo específico no relatório
// (sábado é a diária normal do dia; domingo é o repouso semanal remunerado).
function diaSemanaDoLocalId(localId) {
  const dataPart = (localId || '').replace(' ½', '').trim();
  const [dia, mes] = dataPart.split('/').map(Number);
  if (!dia || !mes) return null;
  return new Date(new Date().getFullYear(), mes - 1, dia).getDay(); // 0=domingo, 6=sábado
}

function labelDiaria(d) {
  const diaSemana = diaSemanaDoLocalId(d.localId);
  if (d.feriado) return 'Feriado';
  if (d.repouso) return diaSemana === 0 ? 'Rep Remunerado Dom' : 'Rep Remunerado Sáb';
  if (d.horas) {
    if (diaSemana === 6) return `Sábado (${d.horas}h)`;
    if (diaSemana === 0) return `Domingo (${d.horas}h)`;
    return `Diária (${d.horas}h)`;
  }
  if (diaSemana === 6) return 'Sábado';
  if (diaSemana === 0) return 'Repouso Remunerado';
  return 'Diária';
}


// Período coberto por uma folha paga: o campo periodoFim (AAAA-MM-DD,
// gravado no fechamento desde 2026-11-15) ou, nas folhas antigas, o fim da
// quinzena ANTERIOR à do pagamento. Achado real, 2026-11-15: fechando a
// folha no próprio dia 15, o corte "pela data de hoje" tratava 01–15/11
// como quinzena em andamento e deixava as diárias de fora (Welington e
// Eduardo com R$ 0) — e o sincronismo, com corte pela data do pagamento,
// relançaria esses dias depois do fechamento (pagamento em dobro).
function fimPeriodoFolhaPaga(p) {
  if (p.periodoFim && /^\d{4}-\d{2}-\d{2}$/.test(p.periodoFim)) {
    const [a, m, d] = p.periodoFim.split('-').map(Number);
    return new Date(a, m - 1, d);
  }
  const dt = p.pagaEm || p.criadoEm;
  if (!dt || !dt.toDate) return null;
  const x = dt.toDate();
  return x.getDate() <= 15 ? new Date(x.getFullYear(), x.getMonth(), 0) : new Date(x.getFullYear(), x.getMonth(), 15);
}
// Primeiro dia que NÃO entra na folha aberta: o dia seguinte à quinzena que
// vem logo depois do último período pago — nunca antes do início da
// quinzena de hoje (folha atrasada continua pegando tudo que já passou).
function inicioForaDaFolhaAberta(pagas) {
  const h = new Date();
  const porHoje = new Date(h.getFullYear(), h.getMonth(), h.getDate() <= 15 ? 1 : 16);
  let ult = null;
  (pagas || []).forEach(p => { const f = fimPeriodoFolhaPaga(p); if (f && (!ult || f > ult)) ult = f; });
  if (!ult) return porHoje;
  const ini = new Date(ult.getFullYear(), ult.getMonth(), ult.getDate() + 1);
  const fimFolha = ini.getDate() === 1 ? new Date(ini.getFullYear(), ini.getMonth(), 15) : new Date(ini.getFullYear(), ini.getMonth() + 1, 0);
  const porPago = new Date(fimFolha.getFullYear(), fimFolha.getMonth(), fimFolha.getDate() + 1);
  return porPago > porHoje ? porPago : porHoje;
}

function sincronizarDiaristas() {
  entradas = entradas.filter(e => e.firestoreLocalId);
  // 'diarias' não tem período fixo: pode já ter dia(s) da quinzena ATUAL
  // (em andamento, ainda não decidida pra nenhum fechamento) sincronizados
  // — exclui esses da tela de edição da folha, mesmo filtro aplicado na
  // prévia de recibo (verRelatorio). Achado real, 2026-10-02.
  const quinzenaAtualInicioSync = inicioForaDaFolhaAberta(_folhasPagasCache);
  _diariasCache.forEach(doc => {
    (doc.dias || []).forEach(d => {
      const dataDia = resolverDataDiaMes(d.localId, quinzenaAtualInicioSync);
      if (dataDia && dataDia >= quinzenaAtualInicioSync) return; // quinzena em andamento, não entra
      entradas.push({
        funcionario:      { id: doc.funcionarioId || '', nome: doc.funcionarioNome, cargo: doc.cargo || '' },
        firestoreLocalId: '',
        localId:          d.localId,
        servico:          labelDiaria(d),
        valor:            d.valor,
        horas:            d.horas || null,
        repouso:          !!d.repouso
      });
    });
    preencherDiasZerados(doc, quinzenaAtualInicioSync);
  });
  filtrarProducaoConflitanteComDiaria();
  filtrarDiariaConflitanteComProducaoPintor();
}

// Pedido do João (2026-11-01): na folha, o diarista aparece com TODOS os
// dias do período (segunda a domingo), inclusive os sem diária, que ficam
// com R$ 0,00 (linha "virtual", não grava nada em 'diarias'). Período = a
// quinzena anterior à atual, estendido pra trás se o balde tiver dia mais
// antigo; nunca antes da admissão.
function _fmtDiaMes(d) {
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function preencherDiasZerados(doc, quinzenaAtualInicio) {
  const fim = new Date(quinzenaAtualInicio); fim.setDate(fim.getDate() - 1);
  const hoje0 = new Date(); hoje0.setHours(0, 0, 0, 0);
  if (fim > hoje0) fim.setTime(hoje0.getTime()); // dia futuro não vira linha "Sem ponto"
  let ini = new Date(fim.getFullYear(), fim.getMonth(), fim.getDate() > 15 ? 16 : 1);
  const existentes = new Set();
  (doc.dias || []).forEach(d => {
    const data = resolverDataDiaMes(d.localId, quinzenaAtualInicio);
    if (!data || data >= quinzenaAtualInicio) return;
    existentes.add(_fmtDiaMes(data));
    if (data < ini) ini = new Date(data);
  });
  const func = _todosFunc.find(f => f.id === doc.funcionarioId);
  const admissao = func && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(func.admissao || '')
    ? (([d, m, a]) => new Date(a, m - 1, d))(func.admissao.split('/').map(Number)) : null;
  if (admissao && admissao > ini) ini = admissao;
  for (let d = new Date(ini); d <= fim; d.setDate(d.getDate() + 1)) {
    const localId = _fmtDiaMes(d);
    if (existentes.has(localId)) continue;
    const ds = d.getDay();
    entradas.push({
      funcionario:      { id: doc.funcionarioId || '', nome: doc.funcionarioNome, cargo: doc.cargo || '' },
      firestoreLocalId: '',
      localId,
      servico:          ds === 6 ? 'Sábado' : ds === 0 ? 'Domingo' : 'Sem ponto',
      valor:            0,
      horas:            null,
      zerado:           true
    });
  }
}

// Item 4 do Desenvolvimento (2026-11-01): só a senha 6535 altera o valor de
// um dia que está R$ 0,00. Se com isso a semana (seg-sex) ficar completa, o
// sábado e o domingo dela voltam a ser pagos (diária cheia), se ainda não
// estiverem lançados.
async function editarDiaZerado(idx) {
  if (folhaBloqueadaParaEdicao()) return;
  const e = entradas[idx];
  if (!e || !e.zerado) return;
  const senha = prompt(`ALTERAR VALOR DO DIA ${e.localId}?\n${e.funcionario.nome}\n\nDigite a senha:`);
  if (senha === null) return;
  if (senha !== '6535') { alert('Senha incorreta.'); return; }

  const func = _todosFunc.find(f => f.id === e.funcionario.id);
  const ref = new Date();
  const data = resolverDataDiaMes(e.localId, ref);
  const diaria = d => func ? (func.salario || 0) / new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() : 0;
  const sugestao = Math.round(diaria(data) * 100) / 100;
  const valorStr = prompt(`Valor do dia ${e.localId} (R$):`, String(sugestao).replace('.', ','));
  if (valorStr === null) return;
  const valor = parseFloat(valorStr.replace(/\./g, '').replace(',', '.'));
  if (isNaN(valor) || valor <= 0) { alert('Valor inválido.'); return; }

  const docRef = db.collection('diarias').doc(e.funcionario.id || e.funcionario.nome);
  const snap = await docRef.get();
  const atual = snap.exists ? snap.data() : {};
  const dias = [...(atual.dias || [])];
  dias.push({ localId: e.localId, valor: Math.round(valor * 100) / 100, ajusteManual: true });

  // Semana completa? (seg a sex com valor > 0)
  let msgSemana = '';
  const ds = data.getDay();
  if (ds >= 1 && ds <= 5) {
    const segunda = new Date(data); segunda.setDate(segunda.getDate() - (ds - 1));
    const comValor = new Set(dias.filter(d => Number(d.valor) > 0).map(d => (d.localId || '').replace(' ½', '').trim()));
    const semanaCompleta = [0, 1, 2, 3, 4].every(i => {
      const dia = new Date(segunda); dia.setDate(dia.getDate() + i);
      return comValor.has(_fmtDiaMes(dia));
    });
    if (semanaCompleta) {
      const sabado = new Date(segunda); sabado.setDate(sabado.getDate() + 5);
      const domingo = new Date(segunda); domingo.setDate(domingo.getDate() + 6);
      [sabado, domingo].forEach(d => {
        const id = _fmtDiaMes(d);
        const jaTemRepouso = dias.some(x => (x.localId || '').replace(' ½', '').trim() === id && (x.repouso || !x.horas) && Number(x.valor) > 0);
        if (!jaTemRepouso) dias.push({ localId: id, valor: Math.round(diaria(d) * 100) / 100, repouso: true, ajusteManual: true });
      });
      msgSemana = '\n\nSemana completa: sábado e domingo voltaram a ser pagos.';
    }
  }

  await docRef.set({
    funcionarioId:   e.funcionario.id || '',
    funcionarioNome: e.funcionario.nome,
    cargo:           e.funcionario.cargo || '',
    dias
  }, { merge: true });
  alert(`Dia ${e.localId} ajustado para ${fmtMoeda(valor)}.${msgSemana}`);
}

db.collection('diarias').onSnapshot(snap => {
  _diariasCache = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  _diariasCarregado = true;
  if (folhaCarregada) {
    sincronizarDiaristas();
    renderizarFolha();
    atualizarHeader();
  }
  _tentarRelatorio();
});

let folhaCarregada      = false;
let folhaCriadoEm       = null;
let apenasProducao      = false; // true quando vindo do mapa (sem ajudantes)
let _saveTimer          = null;

function agendarSave() {
  clearTimeout(_saveTimer);
  if (!entradas.length) return;
  _saveTimer = setTimeout(() => salvarFolha(true, false), 1500);
}
let calAno           = new Date().getFullYear();
let calMesAtual      = new Date().getMonth();
let diasSelecionados  = new Map(); // key → 'full' | 'half' (ajudante) ou número de horas (pintor)
let diasPreCarregados = new Set(); // dias já salvos na folha (exigem senha para remover)
let diasPreCarregadosOriginal = new Set(); // os mesmos, como estavam ao abrir o calendário
let modoDiariaHoras   = false; // true quando o calendário está sendo usado por um pintor em modo Diária

function ehAjudante(cargo) {
  return (cargo || '').toLowerCase().includes('ajudante');
}

// Um funcionário com cargo Ajudante pode ser marcado no cadastro com dois
// campos independentes: porProducao (remunerado igual Pintor/Raspador) e
// porDiaria (remunerado por diária, o padrão). Um ajudante pode ter os
// dois marcados ao mesmo tempo — nesse caso ele deve poder escolher, ao
// ser selecionado na Folha, se o lançamento é de Diária ou de Produção
// (ver escolherTipoAjudanteAmbos). cargo continua "Ajudante" nos dois
// casos (é o cargo de verdade dele), só a forma de pagamento muda.
//
// Cadastro antigo (sem o campo porDiaria, de antes dele existir) precisa
// do MESMO default de sempre pra não regredir: antes, porDiaria não
// existia e a regra era simplesmente "ajudante sem porProducao = diária".
// Se porDiaria estiver ausente, replica essa regra antiga em vez de
// assumir true sempre — senão um ajudante já marcado como porProducao
// (ex: Leonardo Ferreira) passa a sincronizar diária do ponto sem nunca
// ter sido configurado assim, e a regra "diária prevalece no mesmo dia"
// zera a produção dele.
function porDiariaEfetivo(func) {
  if (!func) return true;
  if (func.porDiaria !== undefined) return func.porDiaria !== false;
  return !func.porProducao;
}
function ehAjudanteDiaria(func) {
  return ehAjudante(func && func.cargo) && porDiariaEfetivo(func);
}
function ehAjudanteProducao(func) {
  return ehAjudante(func && func.cargo) && !!(func && func.porProducao);
}

// Para ajudante, se no mesmo dia houver diária e produção, a diária prevalece:
// o valor da produção daquele dia é zerado (não soma no total), mas o serviço
// continua aparecendo na folha (com valor R$ 0,00) para efeito de registro.
// Exceção: quem está marcado "Remunerar por Produção" no cadastro é pago
// pela produção mesmo tendo diária no mesmo dia — essa marcação já significa
// que a pessoa deve ser remunerada pelo trabalho de produção que fizer,
// então a regra de "diária substitui" não deveria se aplicar a ela. Achado
// real, 2026-10-02 (Gustavo, ajudante diarista, marcado pontualmente como
// também remunerado por produção num dia específico).
function filtrarProducaoConflitanteComDiaria() {
  const diasComDiaria = new Set();
  entradas.forEach(e => {
    if (e.firestoreLocalId) return; // só diárias
    if (e.zerado) return; // linha de R$ 0,00 só de exibição, não é diária
    const diaMes = (e.localId || '').replace(' ½', '').trim();
    if (!diaMes) return;
    diasComDiaria.add(`${e.funcionario.id || e.funcionario.nome}|${diaMes}`);
  });
  entradas = entradas.map(e => {
    if (!e.firestoreLocalId) return e; // mantém diárias
    if (!ehAjudante(e.funcionario.cargo)) return e; // regra é só para ajudante
    if (!e.dataRegistro) return e;
    const func = (_todosFunc || []).find(x => x.id === e.funcionario.id);
    if (func && func.porProducao === true) return e; // exceção: remunerado por produção
    const diaMes = e.dataRegistro.split('/').slice(0, 2).join('/');
    if (!diasComDiaria.has(`${e.funcionario.id || e.funcionario.nome}|${diaMes}`)) return e;
    return { ...e, valor: 0 };
  });
}

function ehPintorOuRaspador(cargo) {
  const c = (cargo || '').toLowerCase();
  return c.includes('pintor') || c.includes('raspador');
}

// Para Pintor/Raspador é o oposto do ajudante: se no mesmo dia houver
// diária e produção, a PRODUÇÃO prevalece (é o valor medido/preciso do
// serviço) e a diária daquele dia é zerada — exceto sábado ou domingo em
// que ele já tem a semana inteira (segunda a sexta) de diária completa:
// nesse caso a diária de fim de semana é um bônus que ele já garantiu e
// mantém mesmo trabalhando produção nesse dia.
function filtrarDiariaConflitanteComProducaoPintor() {
  const diasComProducao = new Set();
  entradas.forEach(e => {
    if (!e.firestoreLocalId) return; // só produção
    if (!ehPintorOuRaspador(e.funcionario.cargo)) return;
    if (!e.dataRegistro) return;
    const diaMes = e.dataRegistro.split('/').slice(0, 2).join('/');
    diasComProducao.add(`${e.funcionario.id || e.funcionario.nome}|${diaMes}`);
  });

  const diasDiariaPorFunc = new Map();
  entradas.forEach(e => {
    if (e.firestoreLocalId) return;
    if (e.zerado) return; // linha de R$ 0,00 só de exibição, não é diária
    if (!ehPintorOuRaspador(e.funcionario.cargo)) return;
    const diaMes = (e.localId || '').replace(' ½', '').trim();
    if (!diaMes) return;
    const key = e.funcionario.id || e.funcionario.nome;
    if (!diasDiariaPorFunc.has(key)) diasDiariaPorFunc.set(key, new Set());
    diasDiariaPorFunc.get(key).add(diaMes);
  });

  function semanaSegASextaCompleta(key, dia, mes) {
    const ano = new Date().getFullYear();
    const data = new Date(ano, mes - 1, dia);
    const diaSemana = data.getDay(); // 0=domingo, 6=sábado
    const deltaSegunda = diaSemana === 0 ? -6 : -(diaSemana - 1);
    const dias = diasDiariaPorFunc.get(key) || new Set();
    for (let i = 0; i < 5; i++) {
      const d = new Date(data);
      d.setDate(d.getDate() + deltaSegunda + i);
      const dm = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (!dias.has(dm)) return false;
    }
    return true;
  }

  entradas = entradas.map(e => {
    if (e.firestoreLocalId) return e; // mantém produção
    if (!ehPintorOuRaspador(e.funcionario.cargo)) return e; // regra é só para Pintor/Raspador
    const diaMes = (e.localId || '').replace(' ½', '').trim();
    if (!diaMes) return e;
    const key = e.funcionario.id || e.funcionario.nome;
    if (!diasComProducao.has(`${key}|${diaMes}`)) return e; // sem conflito nesse dia
    const [dia, mes] = diaMes.split('/').map(Number);
    if (!dia || !mes) return e;
    const diaSemana = new Date(new Date().getFullYear(), mes - 1, dia).getDay();
    if ((diaSemana === 0 || diaSemana === 6) && semanaSegASextaCompleta(key, dia, mes)) {
      return e; // bônus de fim de semana já garantido, mantém mesmo com produção
    }
    return { ...e, valor: 0 };
  });
}

// ── Sincroniza diárias de ajudantes a partir do ponto (quinzena atual) ──────
// Regras:
// - Conta como "diária trabalhada" qualquer dia da quinzena em que o ajudante
//   tenha ENTRADA e SAÍDA registradas no ponto (horários são ignorados).
// - Bônus semanal: numa segunda-feira, olhando a semana passada (seg a sáb):
//   • se trabalhou o sábado e teve >=5 diárias na semana → domingo = 2 diárias
//   • se NÃO trabalhou o sábado mas seg-sex está completo (5/5) → sábado e
//     domingo = 1 diária cada
// Roda toda vez que a página é aberta; só ADICIONA dias que ainda não existem
// na coleção 'diarias' (não mexe em dias já lançados manualmente).
async function sincronizarDiariasAjudantesPorPonto() {
  try {
    const hoje = new Date();
    const hojeSemHora = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
    const ano = hoje.getFullYear(), mes = hoje.getMonth();
    const quinzenaInicio = new Date(ano, mes, hoje.getDate() <= 15 ? 1 : 16);
    const quinzenaFim    = hoje.getDate() <= 15 ? new Date(ano, mes, 15) : new Date(ano, mes + 1, 0);

    // 'diarias' não tem período fixo: "Fechar Medição/Folha" apaga TODOS os
    // documentos que existirem no momento em que roda, seja lá qual dia for.
    // Por isso a checagem certa não é "essa quinzena já foi fechada"
    // (comparar com a data de pagamento engana quando o fechamento atrasa
    // pro meio da quinzena seguinte — foi isso que deixou 16-30/09/2026 sem
    // sincronizar, mesmo abrindo a tela), e sim "esse DIA específico já foi
    // varrido por algum fechamento posterior?" — usa o pagamento mais
    // recente como corte: dias até essa data (inclusive) não recria, dias
    // depois são do ciclo novo. Corrigido pelo Claude a pedido do João,
    // 2026-10-01 (mesma lógica espelhada na Cloud Function agendada).
    const pagasSnap = await db.collection('folhas').where('status', '==', 'paga').get();
    // Corte = fim do último período pago (fimPeriodoFolhaPaga, 2026-11-15).
    let ultimoPeriodoPago = null;
    pagasSnap.docs.forEach(doc => {
      const f = fimPeriodoFolhaPaga(doc.data());
      if (f && (!ultimoPeriodoPago || f > ultimoPeriodoPago)) ultimoPeriodoPago = f;
    });
    // Corte = último dia da quinzena ANTERIOR à do pagamento (pedido do João,
    // 2026-11-04): o fechamento só varre dias antes do início da quinzena em
    // que é pago e preserva os da quinzena corrente. Antes o corte era o
    // próprio dia do pagamento — a folha paga em 16/10 fez o 16/10 (dia
    // trabalhado, ainda não sincronizado na hora) ser tratado como "já pago"
    // e nunca entrar em folha nenhuma (Eduardo e Welington).
    const ultimoPagamentoSemHora = ultimoPeriodoPago;
    function jaPago(date) {
      return !!ultimoPagamentoSemHora && date <= ultimoPagamentoSemHora;
    }

    // Margem generosa: mesmo que a quinzena comece no meio da semana (ex:
    // quarta), garante que segunda/terça daquela semana — que podem cair na
    // quinzena/mês anterior — sejam buscadas para decidir corretamente o
    // bônus de domingo (só corta o domingo com falta real seg-sex).
    const janelaInicio = new Date(quinzenaInicio);
    janelaInicio.setDate(janelaInicio.getDate() - 14);
    const janelaFimExclusiva = new Date(quinzenaFim);
    janelaFimExclusiva.setDate(janelaFimExclusiva.getDate() + 1);

    const [snapPontos, snapFunc] = await Promise.all([
      db.collection('pontos')
        .where('timestamp', '>=', firebase.firestore.Timestamp.fromDate(janelaInicio))
        .where('timestamp', '<',  firebase.firestore.Timestamp.fromDate(janelaFimExclusiva))
        .get(),
      db.collection('funcionarios').get()
    ]);

    const ajudantes = snapFunc.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(f => f.ativo !== false && ehAjudanteDiaria(f));
    if (!ajudantes.length) return;

    // funcionarioId -> Map(diaKey -> { entrada: Date|null, saida: Date|null })
    // (entrada = mais cedo do dia, saída = mais tarde do dia, se houver mais de um registro)
    const registrosPorFunc = new Map();
    snapPontos.docs.forEach(doc => {
      const d = doc.data();
      if (!d.funcionarioId || !d.timestamp || !d.tipo) return;
      const dt = d.timestamp.toDate();
      const diaKey = `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
      if (!registrosPorFunc.has(d.funcionarioId)) registrosPorFunc.set(d.funcionarioId, new Map());
      const dias = registrosPorFunc.get(d.funcionarioId);
      if (!dias.has(diaKey)) dias.set(diaKey, { entrada: null, saida: null, editado: false });
      const info = dias.get(diaKey);
      if (d.tipo === 'entrada' && (!info.entrada || dt < info.entrada)) info.entrada = dt;
      if (d.tipo === 'saida'   && (!info.saida   || dt > info.saida))   info.saida   = dt;
      if (d.editadoManual) info.editado = true;
    });

    // Dia com falta/suspensão registrada no Rel. Ponto não conta como
    // trabalhado, mesmo que tenha ponto batido (mesma regra em functions/index.js).
    const ocSnap = await db.collection('ocorrencias').get();
    ocSnap.docs.forEach(o => {
      const oc = o.data();
      const [a, m, dd] = (oc.dataISO || '').split('-').map(Number);
      if (!a || !oc.funcionarioId) return;
      const dias = registrosPorFunc.get(oc.funcionarioId);
      if (dias) dias.delete(`${a}-${m - 1}-${dd}`);
    });

    function trabalhou(funcionarioId, date) {
      const dias = registrosPorFunc.get(funcionarioId);
      if (!dias) return false;
      const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
      const info = dias.get(key);
      return !!(info && info.entrada && info.saida);
    }

    // Horas realmente trabalhadas no dia, contadas a partir das 7:00 (chegar
    // antes não soma hora extra) até a saída registrada. null = sem
    // entrada+saída no ponto nesse dia (não deu pra apurar).
    function horasTrabalhadasDia(funcionarioId, date) {
      const dias = registrosPorFunc.get(funcionarioId);
      if (!dias) return null;
      const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
      const info = dias.get(key);
      if (!info || !info.entrada || !info.saida) return null;
      const pisoEntrada = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 7, 0, 0);
      const entradaEfetiva = info.entrada > pisoEntrada ? info.entrada : pisoEntrada;
      const horas = (info.saida - entradaEfetiva) / 3600000;
      return horas > 0 ? horas : 0;
    }

    function diasNoMes(a, m) { return new Date(a, m + 1, 0).getDate(); }
    function valorDiaria(func, date) { return (func.salario || 0) / diasNoMes(date.getFullYear(), date.getMonth()); }
    function fmtDiaMes(date) { return `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}`; }

    // Divisor líquido (horas de trabalho, já sem o almoço) de um dia cheio:
    // 8h na sexta, 9h nos demais (seg-qui e sáb) — confirmado pelo João,
    // 2026-10-01: bate exato com "44h trabalhadas = semana cheia" (4 dias×9h
    // + 1 sexta×8h = 44h, seg a sexta, sem precisar do sábado).
    function divisorLiquidoDia(date) { return date.getDay() === 5 ? 8 : 9; }

    // horasTrabalhadasDia mede o intervalo bruto do ponto (entrada até
    // saída) — como ninguém bate ponto pro almoço separado, esse intervalo
    // sempre inclui 1h de almoço no meio. horasLiquidasDia desconta essa 1h,
    // pra comparar com o divisor líquido (8h/9h) nos dois lugares que usam
    // isso: o valor da diária do dia e o total semanal do bônus de domingo.
    // null = sem ponto apurado nesse dia (mantém o null, não vira 0).
    function horasLiquidasDia(funcionarioId, date) {
      const brutas = horasTrabalhadasDia(funcionarioId, date);
      if (brutas === null) return null;
      return Math.max(0, brutas - 1);
    }

    // Pedido do João (2026-09-15, divisor líquido + desconto de almoço
    // ajustados em 2026-10-01): diária de ajudante deixa de ser valor cheio
    // fixo por dia trabalhado e passa a ser proporcional às horas líquidas
    // batidas no ponto (já descontada 1h de almoço): valor_hora = diária/9
    // (dias normais) ou diária/8 (sextas), multiplicado pelas horas líquidas
    // do dia (limitado ao divisor — hora extra não é paga aqui; exceção: dia
    // com horário alterado no mapa do ponto paga as horas a mais pelo valor
    // normal da hora, pedido do João 2026-11-07). Dias ANTES
    // de hoje que ainda não tinham diária lançada continuam pela regra
    // antiga (valor cheio se bateu entrada+saída) — não mexe em nada já
    // apurado.
    function valorDiariaPorHoras(func, date, horasLiquidas, semTeto) {
      const divisor = divisorLiquidoDia(date);
      const horasPagas = semTeto ? horasLiquidas : Math.min(horasLiquidas, divisor);
      return Math.round((valorDiaria(func, date) / divisor) * horasPagas * 100) / 100;
    }

    // Feriados: cadastrados pelo calendário do Rel. Ponto
    // (configuracoes/feriados.datas) — não contam como falta na semana e o
    // diarista recebe a diária do feriado.
    const ferSnap = await db.collection('configuracoes').doc('feriados').get().catch(() => null);
    const FERIADOS_FOLHA = ferSnap && ferSnap.exists && Array.isArray(ferSnap.data().datas) ? ferSnap.data().datas : [];
    const ehFeriado = d => FERIADOS_FOLHA.includes(
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);

    for (const func of ajudantes) {
      // chave = 'dd/mm' (dia trabalhado) ou 'dd/mm|R' (repouso remunerado) —
      // o mesmo sábado/domingo pode ter as duas coisas (pedido do João,
      // 2026-11-01, opção "a": semana completa ganha o repouso E as horas).
      const novosDias = new Map();
      const add = (date, item) => novosDias.set(fmtDiaMes(date) + (item.repouso ? '|R' : ''), { localId: fmtDiaMes(date), ...item });
      const admissao = /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(func.admissao || '')
        ? (([d, m, a]) => new Date(a, m - 1, d))(func.admissao.split('/').map(Number)) : null;

      // 1. Dias trabalhados (segunda a domingo) — valor pelas horas líquidas
      for (let d = new Date(quinzenaInicio); d <= quinzenaFim; d.setDate(d.getDate() + 1)) {
        if (jaPago(d)) continue;
        // Dia útil já passado também vai pelas horas do ponto — a regra
        // antiga (valor cheio) lançava cheio todo dia que o sincronismo
        // pegava atrasado (achado real, 2026-11-07, Welington 04-06/11).
        const horas = horasLiquidasDia(func.id, d);
        if (horas !== null && horas > 0) {
          const ed = !!(registrosPorFunc.get(func.id)?.get(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`)?.editado);
          add(d, { valor: valorDiariaPorHoras(func, d, horas, ed), horas: Math.round(horas * 10) / 10 });
        }
      }

      // 1b. Feriado em dia útil: diarista recebe a diária cheia sem trabalhar
      // (9h seg-qui / 8h sex = a diária inteira pelo divisor do dia). Quem é
      // por produção não entra nesta lista. Pedido do João, 2026-11-02.
      for (let d = new Date(quinzenaInicio); d <= quinzenaFim && d <= hojeSemHora; d.setDate(d.getDate() + 1)) {
        if (d.getDay() === 0 || d.getDay() === 6 || !ehFeriado(d) || jaPago(d)) continue;
        if (admissao && d < admissao) continue;
        if (!novosDias.has(fmtDiaMes(d))) add(new Date(d), { valor: valorDiaria(func, d), feriado: true });
      }

      // 2. Repouso remunerado (sábado + domingo), pedido do João 2026-11-01:
      // semana com segunda a sexta todos trabalhados → ganha os dois; qualquer
      // falta (inclusive falta/suspensão registrada) → perde os dois. Feriado
      // e dias antes da admissão não contam como falta. Avaliado a partir do
      // domingo da semana.
      for (let dom = new Date(quinzenaInicio); dom <= quinzenaFim && dom <= hojeSemHora; dom.setDate(dom.getDate() + 1)) {
        if (dom.getDay() !== 0) continue;
        const segunda = new Date(dom); segunda.setDate(segunda.getDate() - 6);
        // Semana inteira antes da admissão não dá repouso (achado real,
        // 2026-12-02: Anderson, admitido 25/11, ganhou o fim de semana 21-22/11).
        let completa = true, considerados = 0;
        for (let i = 0; i < 5; i++) {
          const dia = new Date(segunda); dia.setDate(dia.getDate() + i);
          if (ehFeriado(dia) || (admissao && dia < admissao)) continue;
          considerados++;
          if (!trabalhou(func.id, dia)) { completa = false; break; }
        }
        if (!completa || considerados === 0) continue;
        const sabado = new Date(dom); sabado.setDate(sabado.getDate() - 1);
        if (!jaPago(sabado)) add(sabado, { valor: valorDiaria(func, sabado), repouso: true });
        if (!jaPago(dom))    add(new Date(dom), { valor: valorDiaria(func, dom), repouso: true });
      }

      if (novosDias.size === 0) continue;

      // 3. Upsert incremental — só adiciona o que ainda não existe
      const docRef  = db.collection('diarias').doc(func.id || func.nome);
      const docSnap = await docRef.get();
      const diasAtuais   = docSnap.exists ? (docSnap.data().dias || []) : [];
      const chaveDia = dd => (dd.localId || '').replace(' ½', '').trim() + (dd.repouso ? '|R' : '');
      const chavesAtuais = new Set(diasAtuais.map(chaveDia));
      // Transição: sábado/domingo já pago pela regra antiga (lançamento cheio,
      // sem horas e sem a marca de repouso) já É o repouso daquele dia.
      const repousoAntigo = new Set(diasAtuais
        .filter(dd => !dd.repouso && !dd.horas)
        .map(dd => (dd.localId || '').replace(' ½', '').trim()));

      const diasParaAdicionar = [];
      novosDias.forEach((info, chave) => {
        if (chavesAtuais.has(chave)) return;
        if (info.repouso && repousoAntigo.has(info.localId)) return;
        const item = { localId: info.localId, valor: info.valor };
        if (info.horas) item.horas = info.horas;
        if (info.repouso) item.repouso = true;
        if (info.feriado) item.feriado = true;
        diasParaAdicionar.push(item);
      });

      // Dia já lançado com valor 0 (salário ainda não preenchido no cadastro
      // quando o ponto sincronizou) é recalculado assim que o salário existe.
      // Achado real, 2026-12-02: Anderson ficou com diária zero na folha.
      // Ajuste manual e dia já pago (fora de novosDias) não são tocados.
      let corrigidos = 0;
      const diasCorrigidos = diasAtuais.map(dd => {
        if (Number(dd.valor) !== 0 || dd.ajusteManual) return dd;
        const info = novosDias.get(chaveDia(dd));
        if (!info || !(info.valor > 0)) return dd;
        corrigidos++;
        const novo = { ...dd, valor: info.valor };
        if (info.horas) novo.horas = info.horas;
        return novo;
      });
      if (!diasParaAdicionar.length && !corrigidos) continue;

      await docRef.set({
        funcionarioId:   func.id || '',
        funcionarioNome: func.nome,
        cargo:           func.cargo || '',
        diaria:          (docSnap.exists && docSnap.data().diaria) || valorDiaria(func, hoje),
        dias:            [...diasCorrigidos, ...diasParaAdicionar]
      }, { merge: true });
    }
  } catch (e) {
    console.error('Erro ao sincronizar diárias por ponto:', e);
  }
}

const MESES_CAL = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
const DOW_CAL   = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];

function abrirCalendario(func) {
  // Segunda trava (a principal é em selecionarFuncionario, que nem deixa
  // chegar até aqui sem PIN Completo) — se algum outro caminho tentar abrir
  // o calendário mesmo assim, não mostra nada, sem alerta nenhum.
  if (sessionStorage.getItem('gw_auth') !== 'completo') return;

  diasSelecionados  = new Map();
  diasPreCarregados = new Set();
  diasPreCarregadosOriginal = new Set();

  // Pré-carrega dias já na folha para este ajudante
  const funcKey = func.id || func.nome;
  const anoAtual = new Date().getFullYear();
  entradas.forEach(e => {
    if ((e.funcionario.id || e.funcionario.nome) !== funcKey) return;
    if (e.firestoreLocalId !== '') return;
    // Linha de R$ 0,00 (só exibição) e repouso remunerado não são dias
    // trabalhados — se entrassem aqui, salvar o calendário pagaria esses dias.
    if (e.zerado || e.repouso) return;
    if (modoDiariaHoras) {
      const [dia, mes] = e.localId.trim().split('/');
      if (!dia || !mes) return;
      const key = `${anoAtual}-${mes.padStart(2,'0')}-${dia.padStart(2,'0')}`;
      diasSelecionados.set(key, e.horas || 0);
      diasPreCarregados.add(key);
      return;
    }
    const meio     = e.localId.includes('½');
    const dataPart = e.localId.replace(' ½', '').trim();
    const [dia, mes] = dataPart.split('/');
    if (!dia || !mes) return;
    const key = `${anoAtual}-${mes.padStart(2,'0')}-${dia.padStart(2,'0')}`;
    diasSelecionados.set(key, meio ? 'half' : 'full');
    diasPreCarregados.add(key);
  });
  diasPreCarregadosOriginal = new Set(diasPreCarregados);

  // Navega para o mês da primeira entrada existente, ou para o mês do
  // período da folha (quinzena ANTERIOR à atual) — antes abria no mês de
  // hoje e um dia marcado ali caía na quinzena em andamento, que a folha
  // não mostra (achado real, 2026-11-07: diária do Geryson foi pra 30/11
  // em vez de 30/10 e "não salvava").
  const fimPeriodoFolha = new Date(inicioQuinzenaAtualFolha().getTime() - 86400000);
  calAno      = fimPeriodoFolha.getFullYear();
  calMesAtual = fimPeriodoFolha.getMonth();
  if (diasSelecionados.size > 0) {
    const first = [...diasSelecionados.keys()].sort()[0];
    calMesAtual = parseInt(first.split('-')[1]) - 1;
  }

  document.getElementById('cal-func-nome').textContent = func.nome;
  renderCalendario();
  atualizarBtnOkCal();
  mostrarView('view-calendario');
}

function calMes(delta) {
  calMesAtual += delta;
  if (calMesAtual < 0)  { calMesAtual = 11; calAno--; }
  if (calMesAtual > 11) { calMesAtual = 0;  calAno++; }
  renderCalendario();
}

let _feriadosFolha = new Set();
db.collection('configuracoes').doc('feriados').onSnapshot(snap => {
  _feriadosFolha = new Set(snap.exists && Array.isArray(snap.data().datas) ? snap.data().datas : []);
});

function renderCalendario() {
  document.getElementById('cal-titulo').textContent = `${MESES_CAL[calMesAtual]} ${calAno}`;
  const primeiroDia = new Date(calAno, calMesAtual, 1).getDay();
  const totalDias   = new Date(calAno, calMesAtual + 1, 0).getDate();
  const hoje        = new Date();

  let html = DOW_CAL.map(d => `<div class="cal-dow">${d}</div>`).join('');
  for (let i = 0; i < primeiroDia; i++) html += `<div class="cal-dia vazio"></div>`;
  for (let d = 1; d <= totalDias; d++) {
    const key   = `${calAno}-${String(calMesAtual + 1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const state = diasSelecionados.get(key);
    const isHj  = (d === hoje.getDate() && calMesAtual === hoje.getMonth() && calAno === hoje.getFullYear()) ? ' hoje' : '';
    let cls, label;
    if (modoDiariaHoras) {
      cls   = state ? ' selecionado' : '';
      label = state ? `${d}<br><span style="font-size:0.5rem">${state}h<br>${fmtMoeda(state * VALOR_HORA_PINTOR)}</span>` : `${d}`;
    } else {
      cls   = state === 'full' ? ' selecionado' : state === 'half' ? ' meio-periodo' : '';
      label = `${d}`;
    }
    // Feriados vêm do calendário do Rel. Ponto (só exibição aqui).
    const fer = _feriadosFolha.has(key) ? ' feriado' : '';
    if (fer) label += '<br><span style="font-size:0.45rem">FER</span>';
    html += `<div class="cal-dia${cls}${isHj}${fer}" onclick="toggleDia('${key}')">${label}</div>`;
  }
  document.getElementById('cal-grid').innerHTML = html;
}

// Conta, entre os OUTROS funcionários (exclui quem está sendo editado agora
// — os dias dele estão em diasSelecionados, não em _diariasCache até salvar),
// quantos já têm diária registrada nesse mesmo dia, filtrando por categoria
// (cargoAlvo: 'ajudante' ou 'pintor' — pintor cobre Pintor/Raspador).
function contarDiariasNoDia(key, cargoAlvo, excluirFuncKey) {
  const [, mes, dia] = key.split('-');
  const alvoLocalId = `${dia}/${mes}`;
  let count = 0;
  _diariasCache.forEach(doc => {
    const fKey = doc.funcionarioId || doc.funcionarioNome;
    if (fKey === excluirFuncKey) return;
    const cargoDoc = (doc.cargo || '').toLowerCase();
    const ehAlvo = cargoAlvo === 'ajudante'
      ? cargoDoc.includes('ajudante')
      : (cargoDoc.includes('pintor') || cargoDoc.includes('raspador'));
    if (!ehAlvo) return;
    const temDia = (doc.dias || []).some(d => (d.localId || '').replace(' ½', '').trim() === alvoLocalId);
    if (temDia) count++;
  });
  return count;
}

// Pedido do João, 2026-11-05 (Leonardo André, diária/produção): ao digitar
// as horas do dia no calendário, já mostra o valor (horas × valor-hora do
// pintor) — no campo, na célula e no total do botão OK.
function atualizarBtnOkCal() {
  const n = diasSelecionados.size;
  const btn = document.getElementById('btn-ok-cal');
  btn.disabled = false;
  let txt = n > 0 ? `OK (${n})` : 'OK';
  if (modoDiariaHoras && n > 0) {
    const total = [...diasSelecionados.values()].reduce((a, h) => a + Number(h || 0) * VALOR_HORA_PINTOR, 0);
    txt += ` · ${fmtMoeda(total)}`;
  }
  btn.textContent = txt;
}

function pedirHorasComValor(key) {
  return new Promise(resolve => {
    const [, mes, dia] = key.split('-');
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:9999;padding:16px';
    ov.innerHTML = `
      <div style="background:#fff;border-radius:14px;padding:18px;width:100%;max-width:320px;font-family:inherit">
        <div style="font-weight:700;margin-bottom:4px">Horas trabalhadas em ${dia}/${mes}</div>
        <div style="font-size:.8rem;color:#777;margin-bottom:10px">Valor da hora: ${fmtMoeda(VALOR_HORA_PINTOR)}</div>
        <input id="ph-horas" type="text" inputmode="decimal" placeholder="Ex: 8 ou 7,5"
          style="width:100%;box-sizing:border-box;font-size:1.2rem;padding:10px;border:1px solid #ccc;border-radius:10px" />
        <div id="ph-valor" style="font-size:1.3rem;font-weight:800;color:#1b5e20;margin:12px 0;min-height:1.6em"></div>
        <div style="display:flex;gap:8px">
          <button id="ph-cancel" style="flex:1;padding:10px;border:none;border-radius:10px;background:#eee;font-weight:700">Cancelar</button>
          <button id="ph-ok" style="flex:1;padding:10px;border:none;border-radius:10px;background:#2e7d32;color:#fff;font-weight:700">OK</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const inp = ov.querySelector('#ph-horas'), out = ov.querySelector('#ph-valor');
    const ler = () => parseFloat((inp.value || '').replace(',', '.'));
    const fechar = v => { ov.remove(); resolve(v); };
    inp.addEventListener('input', () => {
      const h = ler();
      out.textContent = !isNaN(h) && h > 0 ? `${String(h).replace('.', ',')}h = ${fmtMoeda(h * VALOR_HORA_PINTOR)}` : '';
    });
    const ok = () => {
      const h = ler();
      if (isNaN(h) || h <= 0) { alert('Valor inválido.'); return; }
      fechar(h);
    };
    ov.querySelector('#ph-ok').onclick = ok;
    ov.querySelector('#ph-cancel').onclick = () => fechar(null);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') fechar(null); });
    setTimeout(() => inp.focus(), 50);
  });
}

function inicioQuinzenaAtualFolha() {
  return inicioForaDaFolhaAberta(_folhasPagasCache);
}

// Dia da quinzena em andamento: fica gravado, mas só entra na próxima folha.
function confirmarDiaQuinzenaAtual(key) {
  const [a, m, d] = key.split('-').map(Number);
  if (new Date(a, m - 1, d) < inicioQuinzenaAtualFolha()) return true;
  return confirm(`${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')} é da quinzena em andamento.\n\nFica salvo, mas NÃO aparece nesta folha — só na próxima.\n\nMarcar mesmo assim?`);
}

function toggleDia(key) {
  if (modoDiariaHoras) {
    const jaSelecionado = diasSelecionados.has(key);
    if (!jaSelecionado && !confirmarDiaQuinzenaAtual(key)) return;
    if (!jaSelecionado) {
      const funcKey = funcionarioAtual.id || funcionarioAtual.nome;
      const limite  = _cfgGeral.limitePintoresDiaria;
      if (contarDiariasNoDia(key, 'pintor', funcKey) >= limite) {
        alert(`Limite de ${limite} pintor(es) por diária já atingido nesse dia.\n\nAjuste o limite em Configurações se precisar liberar mais.`);
        return;
      }
      pedirHorasComValor(key).then(horas => {
        if (horas === null) return;
        diasSelecionados.set(key, horas);
        renderCalendario();
        atualizarBtnOkCal();
      });
      return;
    } else {
      if (diasPreCarregados.has(key)) {
        const senha = prompt('Remover este dia da folha?\n\nDigite a senha:');
        if (senha === null) return;
        if (senha !== '2248') { alert('Senha incorreta.'); return; }
        diasPreCarregados.delete(key);
      }
      diasSelecionados.delete(key);
    }
    renderCalendario();
    atualizarBtnOkCal();
    return;
  }
  const state = diasSelecionados.get(key);
  if (!state && !confirmarDiaQuinzenaAtual(key)) return;
  if (!state) {
    const funcKey = funcionarioAtual.id || funcionarioAtual.nome;
    const limite  = _cfgGeral.limiteAjudantesDiaria;
    if (contarDiariasNoDia(key, 'ajudante', funcKey) >= limite) {
      alert(`Limite de ${limite} ajudante(s) por diária já atingido nesse dia.\n\nAjuste o limite em Configurações se precisar liberar mais.`);
      return;
    }
    diasSelecionados.set(key, 'full');
  } else if (state === 'full') {
    diasSelecionados.set(key, 'half');
  } else {
    if (diasPreCarregados.has(key)) {
      const senha = prompt('Remover este dia da folha?\n\nDigite a senha:');
      if (senha === null) return;
      if (senha !== '2248') { alert('Senha incorreta.'); return; }
      diasPreCarregados.delete(key);
    }
    diasSelecionados.delete(key);
  }
  renderCalendario();
  atualizarBtnOkCal();
}

async function confirmarDias() {
  const docId = funcionarioAtual.id || funcionarioAtual.nome;
  let dias, diaria;
  const docRef = db.collection('diarias').doc(docId);
  const docAtual = await docRef.get().catch(() => null);
  const atuais = docAtual && docAtual.exists ? (docAtual.data().dias || []) : [];
  const anoCal = new Date().getFullYear();
  const keyDe = d => {
    const [dia, mes] = (d.localId || '').replace(' ½', '').trim().split('/');
    return `${anoCal}-${(mes || '').padStart(2, '0')}-${(dia || '').padStart(2, '0')}`;
  };

  if (modoDiariaHoras) {
    diaria = 0;
    dias = [...diasSelecionados.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, horas]) => {
        const [, mes, dia] = key.split('-');
        const valor = Math.round(horas * VALOR_HORA_PINTOR * 100) / 100;
        return { localId: `${dia}/${mes}`, valor, horas };
      });
  } else {
    const totalDiasMes = new Date(calAno, calMesAtual + 1, 0).getDate();
    diaria = totalDiasMes > 0 ? (funcionarioAtual.salario || 0) / totalDiasMes : 0;
    dias = [...diasSelecionados.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .flatMap(([key, state]) => {
        const [ano, mes, dia] = key.split('-');
        const meio = state === 'half';
        // Dia que já estava lançado inteiro e continua marcado: mantém a linha
        // como está (horas do ponto, feriado, ajuste ✏). Antes virava diária
        // cheia e o diarista deixava de ser pago por hora (achado real,
        // 2026-11-07, Welington).
        if (!meio) {
          const existentes = atuais.filter(d => !d.repouso && !(d.localId || '').includes('½') && keyDe(d) === key);
          if (existentes.length) return existentes;
        }
        const diariaDia = (funcionarioAtual.salario || 0) / new Date(+ano, +mes, 0).getDate();
        return [{ localId: `${dia}/${mes}${meio ? ' ½' : ''}`, valor: meio ? diariaDia / 2 : diariaDia }];
      });
  }

  // O calendário só mexe nos dias que mostrou: repousos remunerados (sábado/
  // domingo de semana completa) e dias fora do período da folha (ex.: a
  // quinzena em andamento) continuam como estavam.
  const preservar = atuais.filter(d => d.repouso
    || (!diasPreCarregadosOriginal.has(keyDe(d)) && !diasSelecionados.has(keyDe(d))));
  dias = [...dias, ...preservar];
  if (dias.length === 0) {
    await docRef.delete().catch(() => {});
  } else {
    await docRef.set({
      funcionarioId:   funcionarioAtual.id   || '',
      funcionarioNome: funcionarioAtual.nome,
      cargo:           funcionarioAtual.cargo || '',
      diaria,
      dias
    });
  }
  mostrarView('view-folha');
}

// ── View Funcionários ──────────────────────────────────────
let _todosFunc = [];

// Folhas pagas — usado por calcularDescontosFixos pra saber se o INSS/
// Passagens da quinzena 16-fim do mês já foi descontado numa folha
// ANTERIOR (ex: folha complementar fechada depois da principal, mesmo
// período) e não descontar de novo. Mesmo filtro em caixa/relatorio.html.
// Achado real, 2026-10-03.
let _folhasPagasCache = [];
db.collection('folhas').where('status', '==', 'paga').onSnapshot(snap => {
  _folhasPagasCache = snap.docs.map(d => d.data());
  // o corte do período das diárias depende das folhas pagas
  if (folhaCarregada && _diariasCarregado) {
    sincronizarDiaristas();
    renderizarFolha();
    atualizarHeader();
  }
});

function renderFuncionarios() {
  const lista = document.getElementById('lista-funcionarios');
  const cargosValidos = apenasProducao ? ['pintor', 'raspador'] : ['pintor', 'raspador', 'ajudante'];
  const docs = _todosFunc
    .filter(f => f.ativo !== false)
    // apenasProducao normalmente exclui ajudante — mas um ajudante marcado
    // como porProducao é remunerado igual a pintor/raspador, então entra
    // mesmo nesse modo restrito.
    .filter(f => f.porProducao || cargosValidos.some(c => (f.cargo || '').toLowerCase().includes(c)));

  if (!docs.length) {
    lista.innerHTML = '<p class="vazio">Nenhum funcionário cadastrado.</p>';
    return;
  }
  lista.innerHTML = '';
  docs.forEach(func => {
    const btn = document.createElement('button');
    btn.className = 'btn-funcionario';
    btn.innerHTML = `
      <span class="func-nome">${escHtml(func.nome)}</span>
      <span class="func-cargo ${(func.cargo||'').toLowerCase()}">${escHtml(func.cargo || '')}</span>
    `;
    btn.onclick = () => selecionarFuncionario(func);
    lista.appendChild(btn);
  });
}

db.collection('funcionarios').orderBy('nome').onSnapshot(snap => {
  _todosFunc = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  renderFuncionarios();
});

// Gesso reservado no Mapa pra outro funcionário não pode ser apontado
// (pedido do João, 2026-11-11). Devolve true (e avisa) se bloqueia.
function reservaBloqueia(servico) {
  const r = servico && servico.status === 'pendente' && servico.reservadoPara;
  if (!r || !funcionarioAtual || r.id === funcionarioAtual.id) return false;
  alert(`Esse serviço está reservado para ${r.nome}.`);
  return true;
}

function _aplicarPendingClick() {
  if (!_pendingClick) return;
  const { local, servico, localid, svidx } = _pendingClick;
  _pendingClick = null;
  if (reservaBloqueia(servico)) return;
  _marcarServico(local, servico, localid, svidx, true);
  _servicosIrmaosDoGrupo(local, servico).forEach(({ servico: irmao, svidx: idx }) => {
    _marcarServico(local, irmao, localid, idx, true);
  });
  atualizarBtnOk();
}

function selecionarFuncionario(func) {
  funcionarioAtual = func;
  aguardandoCalendarioAjudante = false;
  servicosSelecionados.clear();
  document.getElementById('func-atual').textContent = func.nome;
  atualizarBtnOk();
  const cargo = (func.cargo || '').toLowerCase();

  // Sem o PIN Completo, a opção de diária não aparece em lugar nenhum —
  // nem modal perguntando "diária ou produção", nem calendário: vai direto
  // pra tela de produção (mapa), como se o funcionário só tivesse esse modo.
  if (sessionStorage.getItem('gw_auth') !== 'completo') {
    modoDiariaHoras = false;
    mostrarView('view-mapa');
    _aplicarPendingClick();
    return;
  }

  // diariaPorHoras (pedido do João, 2026-12-09, Leonardo Ferreira): a
  // diária funciona exatamente como a do pintor (Leonardo André) — modal
  // Diária/Produção e calendário por horas × VALOR_HORA_PINTOR. O cadastro
  // fica com porDiaria=false pra não receber diária automática do ponto.
  if (func.diariaPorHoras === true || cargo.includes('pintor')) {
    document.getElementById('modal-tipo-nome').textContent = func.nome;
    document.getElementById('modal-tipo-pintor').classList.add('ativa');
  } else if (ehAjudanteDiaria(func) && ehAjudanteProducao(func)) {
    // Ajudante com os dois modos marcados no cadastro — pergunta qual tipo
    // de lançamento é essa entrada, antes de decidir entre diária ou mapa.
    document.getElementById('modal-tipo-nome-ajudante-ambos').textContent = func.nome;
    document.getElementById('modal-tipo-ajudante-ambos').classList.add('ativa');
  } else if (ehAjudanteDiaria(func)) {
    if (_pendingClick) {
      // Veio do mapa clicando direto num serviço de Tratamento — já sabemos o tipo, dá andamento
      aguardandoCalendarioAjudante = true;
      modoDiariaHoras = false;
      mostrarView('view-mapa');
      _aplicarPendingClick();
    } else {
      document.getElementById('modal-tipo-nome-ajudante').textContent = func.nome;
      document.getElementById('modal-tipo-ajudante').classList.add('ativa');
    }
  } else {
    modoDiariaHoras = false;
    mostrarView('view-mapa');
    _aplicarPendingClick();
  }
}

function fecharModalTipoPintor() {
  document.getElementById('modal-tipo-pintor').classList.remove('ativa');
}

function escolherTipoPintor(tipo) {
  fecharModalTipoPintor();
  if (tipo === 'diaria') {
    _pendingClick = null;
    modoDiariaHoras = true;
    abrirCalendario(funcionarioAtual);
  } else {
    modoDiariaHoras = false;
    mostrarView('view-mapa');
    _aplicarPendingClick();
  }
}

function fecharModalTipoAjudante() {
  document.getElementById('modal-tipo-ajudante').classList.remove('ativa');
}

// Ajudante fazendo Tratamento de Paredes e Tetos: marca o(s) apartamento(s) no
// mapa (como um pintor) e, em seguida, abre o calendário para marcar a diária.
let aguardandoCalendarioAjudante = false;

function escolherTipoAjudante(tipo) {
  fecharModalTipoAjudante();
  if (tipo === 'tratamento') {
    _pendingClick = null;
    aguardandoCalendarioAjudante = true;
    modoDiariaHoras = false;
    mostrarView('view-mapa');
    _aplicarPendingClick();
  } else {
    aguardandoCalendarioAjudante = false;
    modoDiariaHoras = false;
    abrirCalendario(funcionarioAtual);
  }
}

function fecharModalTipoAjudanteAmbos() {
  document.getElementById('modal-tipo-ajudante-ambos').classList.remove('ativa');
}

// Ajudante com Produção e Diária marcadas ao mesmo tempo no cadastro:
// pergunta primeiro qual dos dois modos é essa entrada. "Diária" segue pro
// mesmo submenu (Tratamento/Serviços Gerais) que o ajudante só-diária já
// usa; "Produção" vai direto pro mapa de serviços, igual pintor/raspador.
function escolherTipoAjudanteAmbos(tipo) {
  fecharModalTipoAjudanteAmbos();
  if (tipo === 'diaria') {
    if (_pendingClick) {
      aguardandoCalendarioAjudante = true;
      modoDiariaHoras = false;
      mostrarView('view-mapa');
      _aplicarPendingClick();
    } else {
      document.getElementById('modal-tipo-nome-ajudante').textContent = funcionarioAtual.nome;
      document.getElementById('modal-tipo-ajudante').classList.add('ativa');
    }
  } else {
    modoDiariaHoras = false;
    mostrarView('view-mapa');
    _aplicarPendingClick();
  }
}

// ── View Mapa ──────────────────────────────────────────────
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
// no mapa, junto dos apartamentos dele (não misturado no grid de
// colunas par/ímpar, que é só pra apartamento).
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

function buildCols(wing) {
  const nums = Object.keys(wing).map(Number);
  if (!nums.length) return [];
  const maxNum  = Math.max(...nums);
  const highOdd = maxNum % 2 === 0 ? maxNum - 1 : maxNum;
  const cols = [];
  for (let odd = highOdd; odd >= 1; odd -= 2) {
    cols.push({ odd, even: odd + 1, oddLocal: wing[odd], evenLocal: wing[odd + 1] });
  }
  return cols;
}

// Lista de serviços clicáveis de um local — compartilhada entre o grid de
// apartamentos (renderAptCell) e a seção separada de Centros Comunitários
// (renderCentroComunitarioCell), que não passam pelo agrupamento por
// torre/bloco (identificação não segue o padrão K2A01).
function renderServicosDoLocal(local) {
  const servs = [...(local.servicos || [])].sort((a, b) => ordemServico(a.nome) - ordemServico(b.nome));
  return servs.map((s, i) => {
    const key = `${local.id}::${i}`;
    const sel = servicosSelecionados.has(key) ? ' selecionado' : '';
    const cursor = (s.status === 'concluido' || s.status === 'em_pagamento') ? ' nao-clicavel' : '';
    const bloq = (s.status === 'pendente' && !servicoLiberadoFolha(s.id)) ? ' bloqueado-folha' : '';
    const res = (s.status === 'pendente' && s.reservadoPara) ? ' reservado' : '';
    return `<div class="apt-serv ${s.status}${sel}${cursor}${bloq}${res}"
                 title="${s.status === 'pendente' && s.reservadoPara ? 'Reservado: ' + escHtml(s.reservadoPara.nome) : ''}"
                 data-localid="${escHtml(local.id)}"
                 data-svidx="${i}"
                 onclick="onServicoClick(this)">${escHtml(nomeMapaServico(s))}</div>`;
  }).join("");
}

function renderAptCell(local) {
  if (!local) return `<div class="apt-vazio"></div>`;
  locaisCache[local.id] = local;
  const numPart = (local.identificacao.match(/\d+$/) || [local.identificacao])[0];
  return `
    <div class="apt-cell">
      <div class="apt-header">Apt: ${escHtml(numPart)}</div>
      ${renderServicosDoLocal(local)}
    </div>`;
}

// Centro Comunitário (pedido do João, 2026-09-17): tipo de local separado
// dos apartamentos, sem torre/bloco/número — mostra a identificação
// completa (célula mais larga, já que não precisa caber lado a lado com
// dezenas de apartamentos) numa seção própria, fora do agrupamento por
// bloco.
function renderCentroComunitarioCell(local) {
  locaisCache[local.id] = local;
  return `
    <div class="apt-cell cc-cell">
      <div class="apt-header">${escHtml(local.identificacao)}</div>
      ${renderServicosDoLocal(local)}
    </div>`;
}

function renderWing(cols) {
  const n = cols.length;
  return `
    <div class="wing" style="grid-template-columns:repeat(${n},30px)">
      ${cols.map(c => renderAptCell(c.oddLocal)).join("")}
      ${cols.map(c => renderAptCell(c.evenLocal)).join("")}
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

function render(data) {
  const centros = data.filter(l => l.tipo === 'Centro Comunitário');
  const halls = data.filter(l => l.tipo === 'Hall dos Aptos');
  const apartamentos = data.filter(l => l.tipo !== 'Centro Comunitário' && l.tipo !== 'Hall dos Aptos');
  const blocos = groupByBloco(apartamentos);
  const hallsPorBloco = groupHallsByBloco(halls);
  const chaves = Object.keys(blocos).sort();
  if (!chaves.length && !centros.length) {
    document.getElementById("mapa").innerHTML = '<p class="empty">Nenhum local cadastrado.</p>';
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

// Detecção de folha existente — precisa do catálogo de serviços JÁ
// carregado pra calcValor acertar de primeira (achado real, 2026-10-02):
// se 'locais' chegasse antes de 'servicos', calcValor rodava com o
// catálogo ainda vazio e travava o item em R$0 pra sempre — o listener
// permanente mais abaixo só corrige valor de item que já tem par salvo em
// 'folhas', então itens novos (sem par salvo ainda) ficavam presos.
// Chamada tanto pelo snapshot de 'locais' quanto pelo de 'servicos', só
// roda de verdade quando os dois já carregaram.
function tentarIniciarFolha() {
  if (folhaCarregada || !_locaisCarregado || !_servicosCarregado) return;
  folhaCarregada = true;
  const amarelos = [];
  locaisData.forEach(local => {
    (local.servicos || []).forEach(s => {
      if (s.status === 'em_pagamento') {
        amarelos.push({
          firestoreLocalId: local.id,
          localId:          local.identificacao,
          servico:          s.nome,
          servicoId:        s.id || null,
          funcionario:      s.funcionario || null,
          dataRegistro:     s.dataRegistro || null,
          valorManual:      s.valorManual != null ? s.valorManual : null
        });
      }
    });
  });

  if (amarelos.length) {
      // 1. Monta produção
      entradas = amarelos.map(s => ({
        funcionario:      s.funcionario || { nome: '(desconhecido)', cargo: '' },
        firestoreLocalId: s.firestoreLocalId,
        localId:          s.localId,
        servico:          s.servico,
        servicoId:        s.servicoId,
        valorManual:      s.valorManual,
        valor:            calcValor(s.servico, (s.funcionario || {}).cargo, s.servicoId, s.valorManual),
        dataRegistro:     s.dataRegistro || null
      }));
      // 2. Adiciona diaristas por cima (depois da produção, para não ser sobrescrito)
      sincronizarDiaristas();
      renderizarFolha();
      atualizarHeader();
      mostrarView('view-folha');

      // Listener permanente — sincroniza em tempo real entre dispositivos
      db.collection('folhas').orderBy('criadoEm', 'desc').limit(1).onSnapshot(fSnap => {
        if (fSnap.empty) return;
        // Folha já PAGA nunca é a folha aberta (bug real, achado 2026-12-17:
        // depois do fechamento, o próximo Relatório/Resumo regravava a prévia
        // POR CIMA da folha paga — ela voltava a "fechada", perdia pagaEm e
        // periodoFim, sumia da DRE e o corte do "já pago" voltava pra folha
        // anterior. Aconteceu com os fechamentos de 16/11 e 09/12/2026).
        // Com null, o próximo save cria um documento novo.
        folhaAbertaId = fSnap.docs[0].data().status === 'paga' ? null : fSnap.docs[0].id;

        const lookup = new Map();
        (fSnap.docs[0].data().grupos || []).forEach(g => {
          if (g.isEncarregado) return;
          (g.itens || []).forEach(item => {
            const entry = { fn: g.funcionario, dataRegistro: item.dataRegistro || null };
            lookup.set(`${item.firestoreLocalId}:${item.servico}`,            entry);
            lookup.set(`${item.firestoreLocalId}:${nomeAbrev(item.servico)}`, entry);
          });
        });

        // Refina apenas funcionário/dataRegistro — NUNCA o valor a partir
        // do snapshot salvo (achado real, 2026-09-17: esse listener
        // reaplicava o valor CONGELADO do último save a cada mudança,
        // desfazendo silenciosamente qualquer reprecificação feita pelo
        // catálogo — Leonardo André continuava preso em R$30/R$50/R$50
        // mesmo depois da correção em calcValor). valor sempre recalculado
        // ao vivo pelo catálogo atual (id primeiro).
        let refinado = false;
        entradas = entradas.map(e => {
          if (!e.firestoreLocalId) return e;
          const found = lookup.get(`${e.firestoreLocalId}:${e.servico}`)
                     || lookup.get(`${e.firestoreLocalId}:${nomeAbrev(e.servico)}`);
          if (!found) return e;
          const novoFn    = found.fn ? { ...e.funcionario, cargo: found.fn.cargo || e.funcionario.cargo || '' } : e.funcionario;
          const novoValor = calcValor(e.servico, novoFn.cargo, e.servicoId, e.valorManual);
          if (novoFn !== e.funcionario || novoValor !== e.valor) refinado = true;
          return { ...e, funcionario: novoFn, valor: novoValor, dataRegistro: found.dataRegistro || e.dataRegistro || null };
        });
        filtrarProducaoConflitanteComDiaria();
        filtrarDiariaConflitanteComProducaoPintor();

        // Sempre re-renderiza aqui: além do refino por lookup, o filtro de
        // conflito diária×produção acima também pode ter alterado valores.
        renderizarFolha();
        atualizarHeader();
      });
  }
}

db.collection("locais").orderBy("identificacao", "asc").onSnapshot(snap => {
  locaisData = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  render(locaisData);

  esconderLoading();
  _locaisCarregado = true;
  tentarIniciarFolha();

  // ── Atualiza folha em tempo real se estiver visível ──
  if (entradas.length && document.getElementById('view-folha').classList.contains('ativa')) {
    const emPagamentoSet = new Set();
    snap.docs.forEach(doc => {
      (doc.data().servicos || []).forEach(s => {
        if (s.status === 'em_pagamento') {
          emPagamentoSet.add(`${doc.id}:${s.nome}`);
          emPagamentoSet.add(`${doc.id}:${nomeAbrev(s.nome)}`);
        }
      });
    });
    const antes = entradas.length;
    entradas = entradas.filter(e =>
      !e.firestoreLocalId  // preserva diárias de ajudantes (sem locais)
      || emPagamentoSet.has(`${e.firestoreLocalId}:${e.servico}`)
    );
    if (entradas.length !== antes) {
      renderizarFolha();
      atualizarHeader();
    }
  }

  _tentarRelatorio(); // chamado após entradas estar completamente populado
}, () => {
  document.getElementById("mapa").innerHTML = '<p class="empty">Erro ao conectar.</p>';
});

// Mapa da Folha: PIN 2248 e 1176 marcam/desmarcam sem senha; qualquer
// outro PIN fica bloqueado (pedido do João, 2026-11-05).
// Alterar a data do registro da produção na própria folha (pedido do João,
// 2026-11-03, tela Desenvolvimento). Confere o ponto do funcionário nesse
// dia: sem entrada (ou com falta/suspensão registrada) = faltou, não deixa;
// entrada sem saída = grava a saída automática 4h depois da entrada (mesma
// regra de saidaAutomaticaProducao nas functions). Muda junto os outros
// itens do mesmo funcionário, no mesmo local e com a mesma data antiga
// (serviços marcados juntos, ex.: Gesso + Massa).
async function alterarDataRegistro(idx) {
  if (folhaBloqueadaParaEdicao()) return;
  if (!pinLiberaMapaFolha()) { alert('Acesso não autorizado.'); return; }
  const e = entradas[idx];
  if (!e || !e.firestoreLocalId) return;
  const txt = prompt(`Nova data do registro (dd/mm/aaaa)\n${e.funcionario.nome} — ${e.localId}`, e.dataRegistro || '');
  if (txt === null) return;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(txt.trim());
  if (!m) { alert('Data inválida. Use dd/mm/aaaa.'); return; }
  const [d, mo, a] = [+m[1], +m[2], +m[3]];
  const ini = new Date(a, mo - 1, d);
  if (ini.getDate() !== d || ini.getMonth() !== mo - 1) { alert('Data inválida.'); return; }
  const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
  if (ini > hoje) { alert('A data não pode ser no futuro.'); return; }
  const dataBR = `${String(d).padStart(2, '0')}/${String(mo).padStart(2, '0')}/${a}`;
  const iso = `${a}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const fim = new Date(a, mo - 1, d + 1);
  const funcId = e.funcionario.id;
  if (!funcId) { alert('Funcionário sem cadastro — não dá pra conferir o ponto.'); return; }

  let pontos, ocorrencias;
  try {
    [pontos, ocorrencias] = await Promise.all([
      db.collection('pontos').where('funcionarioId', '==', funcId).get(),
      db.collection('ocorrencias').where('funcionarioId', '==', funcId).get()
    ]);
  } catch (err) { alert('Erro ao conferir o ponto: ' + (err.message || err)); return; }

  const oc = ocorrencias.docs.map(x => x.data()).find(o => o.dataISO === iso && (o.tipo === 'falta' || o.tipo === 'suspensao'));
  const doDia = pontos.docs.map(x => x.data()).filter(p => {
    const t = p.timestamp && p.timestamp.toDate ? p.timestamp.toDate() : null;
    return t && t >= ini && t < fim;
  });
  const entradasDia = doDia.filter(p => p.tipo === 'entrada').map(p => p.timestamp.toDate()).sort((x, y) => x - y);
  const temSaida = doDia.some(p => p.tipo === 'saida');

  if (oc || !entradasDia.length) {
    alert(`${e.funcionario.nome} faltou em ${dataBR}${oc ? ` (${oc.tipo === 'suspensao' ? 'suspensão' : 'falta'} registrada)` : ' (sem entrada no ponto)'}.\n\nA produção não pode ser registrada nesse dia.`);
    return;
  }

  let avisoSaida = '';
  if (!temSaida) {
    const saida = new Date(entradasDia[0].getTime() + 4 * 3600000);
    try {
      await db.collection('pontos').add({
        funcionarioId: funcId, funcionarioNome: e.funcionario.nome || '', cargo: e.funcionario.cargo || '',
        tipo: 'saida', timestamp: firebase.firestore.Timestamp.fromDate(saida),
        saidaAutomaticaProducao: true, localizacao: null
      });
    } catch (err) { alert('Erro ao registrar a saída automática: ' + (err.message || err)); return; }
    avisoSaida = `\n\nEle tinha só a entrada nesse dia — saída registrada automaticamente às ${saida.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} (entrada + 4h).`;
  }

  const antiga = e.dataRegistro || null;
  let n = 0;
  entradas = entradas.map(x => {
    if (x === e || (x.firestoreLocalId === e.firestoreLocalId && x.funcionario.id === funcId && (x.dataRegistro || null) === antiga)) {
      n++;
      return { ...x, dataRegistro: dataBR };
    }
    return x;
  });
  filtrarProducaoConflitanteComDiaria();
  filtrarDiariaConflitanteComProducaoPintor();
  renderizarFolha();
  atualizarHeader();
  salvarFolha(true, false);
  alert(`Data do registro alterada para ${dataBR} (${n} serviço${n > 1 ? 's' : ''} em ${e.localId}).${avisoSaida}`);
}

function pinLiberaMapaFolha() {
  if (sessionStorage.getItem('gw_auth') === 'completo') return true;
  // Só o PIN 2248 lança/remove/altera manualmente no mapa da folha; o resto
  // entra pela ficha no WhatsApp (pedido do João, 2026-11-28 — o 1176 saiu).
  const pin = sessionStorage.getItem('gw_pin') || '';
  return pin === '2248';
}

function onServicoClick(el) {
  if (folhaBloqueadaParaEdicao()) return;
  if (!pinLiberaMapaFolha()) { alert('Acesso não autorizado.'); return; }
  const local    = locaisCache[el.dataset.localid];
  const servicos = [...(local.servicos || [])].sort((a, b) => ordemServico(a.nome) - ordemServico(b.nome));
  const servico  = servicos[parseInt(el.dataset.svidx)];
  if (servico.status === 'concluido') return;

  if (servico.status === 'em_pagamento') {
    if (!confirm(`Remover "${nomeAbrev(servico.nome)}" do local ${local.identificacao} da folha?`)) return;
    const novosServicos = (local.servicos || []).map(s =>
      s === servico ? { ...s, status: 'pendente', funcionario: null } : s
    );
    db.collection('locais').doc(local.id).update({ servicos: novosServicos });
    entradas = entradas.filter(e =>
      !(e.firestoreLocalId === local.id && nomeAbrev(e.servico) === nomeAbrev(servico.nome))
    );
    renderizarFolha();
    atualizarHeader();
    return;
  }

  const key = `${el.dataset.localid}::${el.dataset.svidx}`;
  const marcando = !servicosSelecionados.has(key);

  if (marcando && !servicoLiberadoFolha(servico.id)) {
    const proprio = _liberadoNoCatalogo(servico.id) ? ' (faz parte de um grupo com serviço bloqueado)' : '';
    alert(`"${nomeAbrev(servico.nome)}" está bloqueado para apontamento na folha${proprio}.`);
    return;
  }

  // Etapas finais (demão etc.) pediam senha e depois confirmação; com o
  // PIN 2248/1176 (conferido acima) marca direto (pedido do João, 2026-11-05).

  if (marcando && !funcionarioAtual) {
    _pendingClick = { key, local, servico, localid: el.dataset.localid, svidx: el.dataset.svidx };
    // Tratamento também pode ser feito por ajudante; os demais serviços, só produção (pintor/raspador)
    apenasProducao = ordemServico(servico.nome) !== 0;
    mostrarView('view-funcionarios');
    return;
  }

  if (marcando && reservaBloqueia(servico)) return;
  _marcarServico(local, servico, el.dataset.localid, el.dataset.svidx, marcando);
  _servicosIrmaosDoGrupo(local, servico).forEach(({ servico: irmao, svidx }) => {
    _marcarServico(local, irmao, el.dataset.localid, svidx, marcando);
  });
  atualizarBtnOk();
}

function atualizarBtnOk() {
  const btn = document.getElementById('btn-ok');
  const n = servicosSelecionados.size;
  btn.textContent = n > 0 ? `OK (${n})` : 'OK';
  btn.disabled = false;
}

// ── Confirmar seleção → adiciona na folha ──────────────────
function confirmarSelecao() {
  if (folhaBloqueadaParaEdicao()) return;
  if (!servicosSelecionados.size) {
    if (aguardandoCalendarioAjudante) {
      aguardandoCalendarioAjudante = false;
      abrirCalendario(funcionarioAtual);
    } else {
      mostrarView('view-folha');
    }
    return;
  }

  servicosSelecionados.forEach(({ local, servico }) => {
    entradas.push({
      funcionario:      funcionarioAtual,
      firestoreLocalId: local.id,
      localId:          local.identificacao,
      servico:          servico.nome,
      servicoId:        servico.id,
      valor:            calcValor(servico.nome, funcionarioAtual.cargo, servico.id),
      dataRegistro:     new Date().toLocaleDateString('pt-BR')
    });
  });
  filtrarProducaoConflitanteComDiaria();
  filtrarDiariaConflitanteComProducaoPintor();

  renderizarFolha();
  atualizarHeader();
  salvarFolha(true, false); // salva o progresso

  if (aguardandoCalendarioAjudante) {
    aguardandoCalendarioAjudante = false;
    abrirCalendario(funcionarioAtual);
  } else {
    mostrarView('view-folha');
  }
}

async function removerDiaria(idx) {
  if (folhaBloqueadaParaEdicao()) return;
  const e = entradas[idx];
  if (!e) return;

  if (!e.firestoreLocalId) {
    // Diarista: atualiza a coleção 'diarias' (onSnapshot sincroniza entradas)
    const docId  = e.funcionario.id || e.funcionario.nome;
    const docRef = db.collection('diarias').doc(docId);
    const doc    = await docRef.get().catch(() => null);
    if (doc && doc.exists) {
      // Mesmo dia pode ter horas trabalhadas E repouso — remove só o clicado.
      const newDias = (doc.data().dias || []).filter(d => !(d.localId === e.localId && !!d.repouso === !!e.repouso));
      if (newDias.length === 0) await docRef.delete().catch(() => {});
      else await docRef.update({ dias: newDias }).catch(() => {});
    }
    return; // onSnapshot cuida de sincronizar entradas
  }

  // Produção: remove local e salva imediatamente
  entradas.splice(idx, 1);
  renderizarFolha();
  atualizarHeader();
  if (entradas.length) salvarFolha(true, false);
}

function fmtMoeda(v) {
  return 'R$ ' + Number(v).toFixed(2).replace('.', ',');
}

// ── View Folha ─────────────────────────────────────────────
function renderizarFolha() {
  const hoje  = new Date().toLocaleDateString('pt-BR');
  const nServ = entradas.filter(e => e.firestoreLocalId).length; // só serviços do mapa

  // ── Bloco do encarregado (topo) ──
  let encarregadoHtml  = '';
  let valorEncarregado = 0;
  if (encarregadoCache) {
    const quinzena = (encarregadoCache.salario || 0) / 2;
    const bonus    = (_cfgGeral.valorServicoEncarregado ?? 5) * nServ;
    valorEncarregado = quinzena + bonus;
    encarregadoHtml = `
      <div class="grupo-func grupo-encarregado">
        <div class="grupo-header">
          <span class="grupo-nome">${escHtml(encarregadoCache.nome)}</span>
          <span class="grupo-cargo encarregado">${escHtml(encarregadoCache.cargo)}</span>
        </div>
        <table class="folha-tabela">
          <thead><tr><th colspan="2">Descrição</th><th>Valor</th></tr></thead>
          <tbody>
            <tr><td colspan="2">Quinzena (50% do salário)</td><td class="td-valor">${fmtMoeda(quinzena)}</td></tr>
            <tr><td colspan="2">${nServ} serviço${nServ !== 1 ? 's' : ''} × ${fmtMoeda(_cfgGeral.valorServicoEncarregado ?? 5)}</td><td class="td-valor">${fmtMoeda(bonus)}</td></tr>
          </tbody>
          <tfoot>
            <tr>
              <td colspan="2" class="td-sub-label">Subtotal</td>
              <td class="td-sub-valor">${fmtMoeda(valorEncarregado)}</td>
            </tr>
          </tfoot>
        </table>
      </div>`;
  }

  // ── Grupos de produção ── (diária e produção ficam em tabelas com colunas
  // diferentes, mas agora dentro do MESMO card por funcionário, já que
  // um pintor/ajudante pode ter os dois tipos de lançamento na mesma folha)
  const grupos = new Map();
  entradas.forEach((e, idx) => {
    const ehDiaria = !e.firestoreLocalId;
    const key = e.funcionario.id || e.funcionario.nome;
    if (!grupos.has(key)) grupos.set(key, { funcionario: e.funcionario, itensDiaria: [], itensProd: [] });
    (ehDiaria ? grupos.get(key).itensDiaria : grupos.get(key).itensProd).push({ ...e, _idx: idx });
  });

  const totalProducao = entradas.reduce((acc, e) => acc + Number(e.valor), 0);
  const totalGeral    = totalProducao + valorEncarregado;

  // Diárias chegam na ordem em que foram lançadas (sync do ponto dia a dia,
  // ou adição manual), não em ordem cronológica — ordena pelo dd/mm do
  // localId antes de exibir.
  function chaveDataLocalId(localId) {
    const dataPart = (localId || '').replace(' ½', '').trim();
    const [dia, mes] = dataPart.split('/').map(Number);
    return (mes || 0) * 100 + (dia || 0);
  }

  const gruposHtml = [...grupos.values()].map(g => {
    g.itensDiaria.sort((a, b) => chaveDataLocalId(a.localId) - chaveDataLocalId(b.localId));
    const subtotalDiaria = g.itensDiaria.reduce((acc, e) => acc + Number(e.valor), 0);
    const subtotalProd   = g.itensProd.reduce((acc, e) => acc + Number(e.valor), 0);
    const subtotalTotal  = subtotalDiaria + subtotalProd;
    const temAmbos = g.itensDiaria.length > 0 && g.itensProd.length > 0;

    const tabelaDiaria = g.itensDiaria.length ? `
        <table class="folha-tabela">
          <thead><tr><th>Data</th><th>Diária</th><th>Valor</th><th></th></tr></thead>
          <tbody>${g.itensDiaria.map(e => `
      <tr>
        <td>${escHtml(e.localId)}</td>
        <td>${escHtml(e.servico)}</td>
        <td class="td-valor">${fmtMoeda(e.valor)}</td>
        <td class="td-del">${e.zerado
          ? `<button class="btn-del-dia" onclick="editarDiaZerado(${e._idx})" title="Alterar valor (pede senha)">✏</button>`
          : `<button class="btn-del-dia" onclick="removerDiaria(${e._idx})">✕</button>`}</td>
      </tr>`).join('')}</tbody>
          <tfoot><tr><td colspan="3" class="td-sub-label">Subtotal</td><td class="td-sub-valor">${fmtMoeda(subtotalDiaria)}</td></tr></tfoot>
        </table>` : '';

    const tabelaProd = g.itensProd.length ? `
        <table class="folha-tabela">
          <thead><tr><th>Local</th><th>Serviço</th><th>Registro</th><th>Valor</th></tr></thead>
          <tbody>${g.itensProd.map(e => `
      <tr>
        <td>${escHtml(e.localId)}</td>
        <td>${escHtml(nomeExibicaoServico(e.servico, e.servicoId))}</td>
        <td style="font-size:0.75rem;color:#888;white-space:nowrap">${escHtml(e.dataRegistro || '—')} <button class="btn-del-dia" onclick="alterarDataRegistro(${e._idx})" title="Alterar data do registro">✏</button></td>
        <td class="td-valor">${fmtMoeda(e.valor)}</td>
      </tr>`).join('')}</tbody>
          <tfoot><tr><td colspan="3" class="td-sub-label">Subtotal</td><td class="td-sub-valor">${fmtMoeda(subtotalProd)}</td></tr></tfoot>
        </table>` : '';

    return `
      <div class="grupo-func">
        <div class="grupo-header">
          <span class="grupo-nome">${escHtml(g.funcionario.nome)}</span>
          <span class="grupo-cargo ${(g.funcionario.cargo||'').toLowerCase()}">${escHtml(g.funcionario.cargo||'')}</span>
        </div>
        ${tabelaDiaria}
        ${tabelaProd}
        ${temAmbos ? `<div class="subtotal-combinado"><span>Subtotal ${escHtml(g.funcionario.nome)}</span><span>${fmtMoeda(subtotalTotal)}</span></div>` : ''}
      </div>`;
  }).join('');

  document.getElementById('folha-documento').innerHTML = `
    <div class="folha-paper">
      <div class="folha-titulo">FOLHA DE PAGAMENTO DA PRODUÇÃO</div>
      <div class="folha-data">Emitida em ${hoje}</div>
      ${encarregadoHtml}
      ${gruposHtml}
      <div class="total-geral">
        <span>TOTAL GERAL</span>
        <span>${fmtMoeda(totalGeral)}</span>
      </div>
    </div>
  `;
}

function atualizarHeader() {
  const barra = document.getElementById('barra-funcionarios');
  if (barra) barra.style.display = entradas.length ? 'flex' : 'none';
  const el = document.getElementById('total-header');
  if (!entradas.length) { el.textContent = ''; return; }
  const totalProd = entradas.reduce((acc, e) => acc + Number(e.valor), 0);
  const nServHeader = entradas.filter(e => e.firestoreLocalId).length;
  const totalEnc  = encarregadoCache
    ? ((encarregadoCache.salario || 0) / 2) + ((_cfgGeral.valorServicoEncarregado ?? 5) * nServHeader)
    : 0;
  const total = totalProd + totalEnc;
  el.textContent = `${entradas.length} item${entradas.length > 1 ? 's' : ''} · R$ ${total.toFixed(2)}`;
}

function imprimirFolha() {
  if (!entradas.length) { alert('Adicione pelo menos um item antes de imprimir.'); return; }
  renderizarFolha();
  mostrarView('view-folha');
  setTimeout(() => window.print(), 200);
}

// ── Salva folha no Firestore (chamado no OK do mapa/calendário e no botão) ──
async function salvarFolha(silencioso = false, completarAjudantes = true) {
  if (folhaBloqueadaParaEdicao()) return null;
  if (!entradas.length && completarAjudantes) return null;

  const btnFechar = document.querySelector('.btn-fechar-folha');
  if (!silencioso && btnFechar) { btnFechar.disabled = true; btnFechar.textContent = 'Salvando...'; }

  // Completa diárias de ajudantes que ainda não foram carregadas pelo fetch em background
  // (não rodar quando chamado de confirmarDias/confirmarSelecao, pois entradas já estão corretas)
  if (completarAjudantes && folhaAbertaId) {
    try {
      const fDoc = await db.collection('folhas').doc(folhaAbertaId).get();
      if (fDoc.exists) {
        if (fDoc.data().criadoEm && !folhaCriadoEm) folhaCriadoEm = fDoc.data().criadoEm;
        const ajudantesJaCarregados = new Set(
          entradas.filter(e => !e.firestoreLocalId).map(e => e.funcionario.id || e.funcionario.nome)
        );
        (fDoc.data().grupos || []).forEach(g => {
          const ehGrupoDiarista = (g.itens || []).length > 0 && (g.itens || []).every(it => !it.firestoreLocalId);
          if (g.isEncarregado || !ehGrupoDiarista) return;
          const key = g.funcionario.id || g.funcionario.nome;
          if (ajudantesJaCarregados.has(key)) return;
          (g.itens || []).forEach(item => {
            if (item.firestoreLocalId) return;
            entradas.push({ funcionario: g.funcionario, firestoreLocalId: '', localId: item.localId, servico: item.servico, valor: Number(item.valor) });
          });
        });
        filtrarProducaoConflitanteComDiaria();
        filtrarDiariaConflitanteComProducaoPintor();
      }
    } catch(e) {}
  }

  const grupos = new Map();
  entradas.forEach(e => {
    const key = e.funcionario.id || e.funcionario.nome;
    if (!grupos.has(key)) grupos.set(key, { funcionario: e.funcionario, itens: [] });
    grupos.get(key).itens.push(e);
  });

  const nServMapa        = entradas.filter(e => e.firestoreLocalId).length;
  const totalProducao    = entradas.reduce((acc, e) => acc + Number(e.valor), 0);
  const valorPorServico  = _cfgGeral.valorServicoEncarregado ?? 5;
  const valorEncarregado = encarregadoCache
    ? ((encarregadoCache.salario || 0) / 2) + (valorPorServico * nServMapa) : 0;
  const totalGeral = totalProducao + valorEncarregado;

  const gruposProducao = [...grupos.values()].map(g => ({
    funcionario: { id: g.funcionario.id || '', nome: g.funcionario.nome, cargo: g.funcionario.cargo || '' },
    subtotal:    g.itens.reduce((acc, e) => acc + Number(e.valor), 0),
    itens:       g.itens.map(e => ({ firestoreLocalId: e.firestoreLocalId || '', localId: e.localId, servico: e.servico, servicoId: e.servicoId || null, valor: Number(e.valor), dataRegistro: e.dataRegistro || null }))
  }));

  const grupoEncarregado = encarregadoCache ? [{
    isEncarregado: true,
    funcionario: { id: encarregadoCache.id, nome: encarregadoCache.nome, cargo: encarregadoCache.cargo || '' },
    subtotal: valorEncarregado,
    itens: [
      { firestoreLocalId: '', localId: '—', servico: 'Quinzena 50%',            valor: (encarregadoCache.salario || 0) / 2 },
      { firestoreLocalId: '', localId: '—', servico: `${nServMapa} serv × ${fmtMoeda(valorPorServico)}`, valor: valorPorServico * nServMapa }
    ]
  }] : [];

  const folhaDoc = {
    data: new Date().toLocaleDateString('pt-BR'),
    criadoEm: firebase.firestore.FieldValue.serverTimestamp(),
    status: 'fechada', totalGeral,
    grupos: [...grupoEncarregado, ...gruposProducao]
  };

  const locaisParaAtualizar = new Map();
  entradas.forEach(e => {
    if (!locaisParaAtualizar.has(e.firestoreLocalId)) locaisParaAtualizar.set(e.firestoreLocalId, new Map());
    locaisParaAtualizar.get(e.firestoreLocalId).set(e.servico, { funcionario: e.funcionario, dataRegistro: e.dataRegistro });
  });

  const batch = db.batch();
  // Trava final contra o mesmo bug: confere no servidor se a folha "aberta"
  // não foi paga nesse meio-tempo (ex.: fechada no Caixa com esta tela aberta).
  if (folhaAbertaId) {
    try {
      const atual = await db.collection('folhas').doc(folhaAbertaId).get({ source: 'server' });
      if (atual.exists && atual.data().status === 'paga') folhaAbertaId = null;
    } catch (e) {
      if (!silencioso) alert('Sem conexão para conferir a folha. Tente de novo.');
      if (!silencioso && btnFechar) { btnFechar.disabled = false; btnFechar.textContent = 'Relatório/Resumo'; }
      return null;
    }
  }
  const folhaRef = folhaAbertaId ? db.collection('folhas').doc(folhaAbertaId) : db.collection('folhas').doc();
  batch.set(folhaRef, folhaDoc);

  locaisParaAtualizar.forEach((servicoFuncMap, firestoreId) => {
    const local = locaisCache[firestoreId];
    if (!local) return;
    const novosServicos = (local.servicos || []).map(s => {
      if (!servicoFuncMap.has(s.nome)) return s;
      const entry = servicoFuncMap.get(s.nome);
      const func  = entry.funcionario;
      return { ...s, status: 'em_pagamento',
        funcionario:  { id: func.id || '', nome: func.nome, cargo: func.cargo || '' },
        dataRegistro: entry.dataRegistro || s.dataRegistro || new Date().toLocaleDateString('pt-BR')
      };
    });
    batch.update(db.collection('locais').doc(firestoreId), { servicos: novosServicos });
  });

  try {
    await batch.commit();
    folhaAbertaId = folhaRef.id;
    if (!silencioso && btnFechar) { btnFechar.disabled = false; btnFechar.textContent = 'Relatório/Resumo'; }
    return { grupos, nServMapa, totalGeral, valorEncarregado };
  } catch(e) {
    if (!silencioso && btnFechar) { btnFechar.disabled = false; btnFechar.textContent = 'Relatório/Resumo'; }
    if (!silencioso) alert('Erro ao salvar. Tente novamente.');
    return null;
  }
}

// Junta os adiantamentos ainda em aberto de cada funcionário — tanto os
// lançados direto no caixa (origem 'Adiantamento', ainda não renomeado pra
// 'Antecipacao' quando uma folha desconta) quanto os solicitados em
// Funcionários e pagos via Contas a Pagar (baixados, ainda sem
// descontadoDaFolha). Mesmo critério usado em caixa/relatorio.html — sem a
// segunda parte, um adiantamento pago via Contas a Pagar nunca aparecia
// aqui, mesmo já tendo sido desembolsado pro funcionário.
//
// Retorna uma LISTA plana (não mais um Map por nome — ver
// buscarAdiantamentoDoFuncionario, mesmo motivo/correção aplicada em
// caixa/relatorio.html em 2026-09-16): o nome digitado no adiantamento é
// uma cópia congelada de quando foi lançado, e casar por nome exato (ou até
// tolerante, mas indexado por nome) deixava de achar o funcionário sempre
// que o cadastro era renomeado depois — o adiantamento ficava fora do
// comprovante e da folha sem avisar ninguém.
async function buscarAdiantamentosMap() {
  const adiantLista = [];
  try {
    const [lancSnap, cpSnap, recSnap] = await Promise.all([
      db.collection('lancamentos').where('origem', 'in', ['ANE->ADIANTAMENTO', 'JOAO->ADIANTAMENTO']).get(),
      db.collection('contasPagar').get(),
      db.collection('contasReceber').where('tipo', '==', 'adiantamento').get()
    ]);
    lancSnap.docs.forEach(d => {
      const r = d.data();
      if (r.contaReceberId) return; // já virou documento no A Receber (abaixo)
      const nome = extrairNomeAdiantamento(r.descricao);
      if (!nome || !r.saida) return;
      adiantLista.push({ nome, valor: r.saida, data: r.data || '', origem: 'Caixa', cpf: r.funcionarioCpf || '' });
    });
    cpSnap.docs.forEach(d => {
      const r = d.data();
      if (r.status !== 'baixado' || r.descontadoDaFolha || r.contaReceberId) return;
      const nome = extrairNomeAdiantamento(r.descricao);
      if (!nome) return;
      const valor = r.valorOriginal !== undefined ? r.valorOriginal : r.valor;
      if (!valor) return;
      adiantLista.push({ nome, valor, data: r.data || '', origem: 'Contas a Pagar', cpf: r.funcionarioCpf || '' });
    });
    // Adiantamentos do A Receber (pedido do João, 2026-12-05): só os em
    // aberto JÁ VENCIDOS entram pra desconto — mesma regra de caixa/relatorio.html.
    const hojeZero = new Date(); hojeZero.setHours(0, 0, 0, 0);
    recSnap.docs.forEach(d => {
      const c = d.data();
      if (c.status === 'baixado' || !(c.valor > 0)) return;
      const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(c.vencimento || c.data || '');
      if (m && new Date(+m[3], +m[2] - 1, +m[1]) > hojeZero) return; // a vencer
      const nome = c.funcionarioNome || extrairNomeAdiantamento(c.descricao);
      if (!nome) return;
      adiantLista.push({ nome, valor: c.valor, data: c.data || '', origem: 'A Receber', cpf: c.funcionarioCpf || '' });
    });
  } catch (e) {}
  return adiantLista;
}

// Extrai o nome de "Adiantamento: {nome} — ..." OU "Adiantamento {nome}" (o
// ":" às vezes é digitado à mão sem ele em lançamentos manuais de Contas a
// Pagar — precisa aceitar os dois formatos, senão o adiantamento some
// silenciosamente do total em aberto e nunca é descontado da folha).
function extrairNomeAdiantamento(descricao) {
  const desc = descricao || '';
  const m = desc.match(/^Adiantamento:?\s+(.+)/);
  if (!m) return null;
  return m[1].split(/\s*[—–\-]/)[0].trim().normalize('NFC');
}

// Tokeniza um nome pra comparação por palavra: minúsculo, sem acento, uma
// palavra por elemento. Mesma função (e mesmo motivo) de
// caixa/relatorio.html — não dá pra usar normNome() por aí porque esse
// arquivo nem tem uma função assim; aqui é escrita direto certa desde o
// início, preservando espaço pra dar pra separar em palavras de verdade.
function tokenizarNome(s) {
  return (s || '').trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .split(/\s+/).filter(Boolean);
}

// Junta em {total, itens} os adiantamentos de um funcionário — prioridade:
// 1) CPF (pedido do João, 2026-09-16): o identificador de verdade, nunca
//    muda nem com renomeação nem com demissão/recontratação. Uma entrada
//    COM cpf gravado só soma se bater exato com o CPF do funcionário-alvo
//    (resolvido via _todosFunc pelo id) — nunca cai pro nome, evita casar
//    com a pessoa errada por coincidência.
// 2) Nome tolerante nos dois sentidos, só pra entradas SEM CPF gravado
//    (lançadas antes dessa correção): o menor conjunto de palavras precisa
//    estar inteiramente contido no outro, não importa de qual lado (o
//    adiantamento ou o grupo da folha) o nome ficou desatualizado.
function buscarAdiantamentoDoFuncionario(adiantLista, func) {
  const f = (_todosFunc || []).find(x => x.id === func?.id);
  const cpfAlvo = (f?.cpf || '').replace(/\D/g, '');
  const palavrasFunc = new Set(tokenizarNome(func?.nome));
  const itens = [];
  let total = 0;
  (adiantLista || []).forEach(({ nome, valor, data, origem, cpf }) => {
    const cpfEntrada = (cpf || '').replace(/\D/g, '');
    let bate = false;
    if (cpfEntrada) {
      bate = !!cpfAlvo && cpfEntrada === cpfAlvo;
    } else if (palavrasFunc.size) {
      const palavrasNome = new Set(tokenizarNome(nome));
      if (palavrasNome.size) {
        const [menor, maior] = palavrasNome.size <= palavrasFunc.size
          ? [palavrasNome, palavrasFunc] : [palavrasFunc, palavrasNome];
        bate = [...menor].every(p => maior.has(p));
      }
    }
    if (!bate) return;
    total += valor;
    itens.push({ data, valor, origem });
  });
  return { total, itens };
}
function adiantTotal(adiantLista, func) {
  return buscarAdiantamentoDoFuncionario(adiantLista, func).total;
}

// ── Botão Relatório/Resumo → salva + mostra comprovante ───────────────────
async function fecharFolha() {
  if (!entradas.length) return;

  const resultado = await salvarFolha(false);
  if (!resultado) return;

  const { grupos, nServMapa, totalGeral, valorEncarregado } = resultado;

  const pagamentos = [];
  const gruposData = [];
  if (encarregadoCache) {
    pagamentos.push({ id: encarregadoCache.id, nome: encarregadoCache.nome, cargo: encarregadoCache.cargo || 'encarregado', valor: valorEncarregado });
  }
  [...grupos.values()].forEach(g => {
    const subtotal = g.itens.reduce((a, e) => a + Number(e.valor), 0);
    pagamentos.push({ id: g.funcionario.id, nome: g.funcionario.nome, cargo: g.funcionario.cargo || '', valor: subtotal });
    gruposData.push({ funcionario: g.funcionario, itens: g.itens });
  });

  const adiantLista = await buscarAdiantamentosMap();

  entradas = [];
  atualizarHeader();
  mostrarComprovante(gruposData, encarregadoCache, valorEncarregado, nServMapa, totalGeral, pagamentos, adiantLista);
}

// Converte "DD/MM/AAAA" num Date local (meia-noite) — mesma convenção usada
// em caixa/relatorio.html.
function parseDataBRparaDate(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec((s || '').trim());
  if (!m) return null;
  const [, d, mo, a] = m;
  const ano = a.length === 2 ? '20' + a : a;
  return new Date(Number(ano), Number(mo) - 1, Number(d));
}

// INSS e Passagens fixos, calculados sobre o salário cadastrado (Salário
// Bruto ou Salário de Referência, conforme o cargo) — mesmo cálculo e mesma
// regra de caixa/relatorio.html: só na quinzena 16-fim do mês, proporcional
// aos dias efetivamente admitido dentro do período pra quem entrou no meio.
// Casa por id primeiro (estável, não muda com renomeação) e só cai pro nome
// tolerante se o id não vier preenchido (achado real em 2026-09-16: essa
// função exigia nome idêntico — case e acento inclusive — pra achar o
// funcionário; qualquer nome congelado desatualizado zerava o desconto
// silenciosamente).
function calcularDescontosFixos(func) {
  const CARGOS_POR_PRODUCAO_REL = ['PINTOR', 'RASPADOR'];
  const hoje = new Date();
  // Pedido do João (2026-09-17): o gatilho era dia 16, mas se a folha da
  // quinzena 1-15 atrasar (ainda estava aberta no dia 17), o desconto de
  // INSS/Passagens da quinzena seguinte já aparecia cedo demais só porque
  // "hoje" já tinha passado do dia 16 — mesmo a folha 1-15 ainda não tendo
  // fechado. Movido pra dia 20, dando mais folga.
  // Achado real, 2026-10-02: o mesmo problema pode acontecer do outro lado
  // — se o fechamento da quinzena 16-fim do mês atrasar pros primeiros
  // dias do mês SEGUINTE (ex: fechando em 02/10 a folha de 16-30/09), dia
  // 2 é "< 20" e o desconto sumia, mesmo essa sendo exatamente a folha que
  // deveria descontar. Considera também os primeiros dias do mês seguinte
  // como "ainda fechando a quinzena 16-fim" — só os dias 11-19 (claramente
  // dentro do ciclo 1-15, antes de qualquer fechamento atrasado fazer
  // sentido) ficam de fora.
  if (hoje.getDate() > 10 && hoje.getDate() < 20) return { inss: 0, passagens: 0 };
  // Período 16-fim do mês que a folha representa: se estamos nos
  // primeiros dias do mês (fechamento atrasado), é o mês ANTERIOR.
  const mesPeriodo = hoje.getDate() <= 10 ? hoje.getMonth() - 1 : hoje.getMonth();

  // Folha complementar do mesmo período: se já existe uma folha PAGA cujo
  // fechamento caiu na mesma janela de gatilho (dia 20 do mês do período
  // até dia 10 do mês seguinte), o INSS/Passagens dessa quinzena já foi
  // descontado — não desconta de novo. Achado real, 2026-10-03.
  const janelaIni = new Date(hoje.getFullYear(), mesPeriodo, 20);
  const janelaFim = new Date(hoje.getFullYear(), mesPeriodo + 1, 10, 23, 59, 59, 999);
  const jaDescontou = (_folhasPagasCache || []).some(p => {
    const c = p.criadoEm;
    if (!c || !c.toDate) return false;
    const dt = c.toDate();
    return dt >= janelaIni && dt <= janelaFim;
  });
  if (jaDescontou) return { inss: 0, passagens: 0 };

  let f = (_todosFunc || []).find(x => x.id === func?.id);
  if (!f) {
    const palavrasAlvo = new Set(tokenizarNome(func?.nome));
    if (palavrasAlvo.size) {
      f = (_todosFunc || []).find(x => {
        const palavrasX = new Set(tokenizarNome(x.nome));
        if (!palavrasX.size) return false;
        const [menor, maior] = palavrasX.size <= palavrasAlvo.size
          ? [palavrasX, palavrasAlvo] : [palavrasAlvo, palavrasX];
        return [...menor].every(p => maior.has(p));
      });
    }
  }
  if (!f) return { inss: 0, passagens: 0 };

  const periodoIni = new Date(hoje.getFullYear(), mesPeriodo, 16);
  const periodoFim = new Date(hoje.getFullYear(), mesPeriodo + 1, 0);
  // INSS e 6% são do MÊS (descontados só na 16-fim): proporção = dias do
  // mês desde a admissão ÷ dias do mês. Antes só valia pra admissão dentro
  // de 16-fim — quem entrou dia 08 pagava o mês cheio (Antônio, 2026-11-07).
  const mesIni = new Date(periodoIni.getFullYear(), periodoIni.getMonth(), 1);
  const diasMes = periodoFim.getDate();
  const admissao = parseDataBRparaDate(f.admissao);
  let fator = 1;
  if (admissao && admissao > periodoFim) fator = 0;
  // descontoMesCheio = exceção definida pelo João (ex.: Eduardo, compensado
  // de outra forma) — desconta o mês cheio mesmo admitido no meio do mês.
  else if (admissao && admissao > mesIni && !f.descontoMesCheio) {
    const diasTrabalhados = Math.round((periodoFim - admissao) / 86400000) + 1;
    fator = Math.max(0, Math.min(1, diasTrabalhados / diasMes));
  }

  // Cargos que já são "por produção" por natureza (Pintor/Raspador) OU quem
  // tem o checkbox "Remunerar por produção" marcado (ex: Leonardo Ferreira,
  // Ajudante) usa o Salário de Referência como base — mesma regra de
  // caixa/relatorio.html.
  const porProd = CARGOS_POR_PRODUCAO_REL.includes((f.cargo || '').toUpperCase()) || f.porProducao === true;
  const base = porProd ? Number(f.salarioReferencia || 0) : Number(f.salario || 0);
  const pct  = Number(f.descontos || 0);
  return { inss: base * pct / 100 * fator, passagens: f.isentoPassagens ? 0 : base * 0.06 * fator };
}

function mostrarComprovante(gruposData, encData, valorEnc, nServ, totalGeral, pagamentos, adiantLista = []) {

  const hoje = new Date().toLocaleDateString('pt-BR');

  let totalDeducoes = 0, totalLiquidoSoma = 0;
  const detalhes = []; // um item por pessoa — corpo mostrado no clique (abrirDetalheComprovante)

  // Líquido negativo (pedido do João, 2026-12-05): todos os vales são
  // descontados e o recibo mostra o negativo; no total da folha ele conta
  // como 0. Ao fechar (caixa/relatorio.html), o negativo coberto por vale vira
  // um novo documento no A Receber pra próxima quinzena.
  const descontosAdiant = (func, liquido) => {
    const itens = adiantItensOrdenados(func);
    const out = itens.map(it => ({ label: 'Adiantamento', valor: it.valor, meta: [it.data, it.origem].filter(Boolean).join(' · ') }));
    const total = itens.reduce((a, it) => a + it.valor, 0);
    const vaiProCR = liquido < 0 ? Math.min(-liquido, total) : 0;
    if (vaiProCR > 0) out.push({ label: 'Saldo negativo → próxima quinzena (A Receber)', valor: 0, meta: fmtMoeda(vaiProCR) });
    return { out, total };
  };
  const adiantItensOrdenados = func => {
    const { itens } = buscarAdiantamentoDoFuncionario(adiantLista, func);
    if (!itens.length) return [];
    return [...itens].sort((a, b) => {
      const da = parseDataBRparaDate(a.data), db_ = parseDataBRparaDate(b.data);
      if (!da && !db_) return 0;
      if (!da) return 1; // sem data conhecida vai pro fim
      if (!db_) return -1;
      return da - db_;
    });
  };

  // Monta o "recibo" (proventos + descontos + líquido) de uma pessoa —
  // usado tanto pro encarregado quanto pros demais funcionários.
  function montarReciboPessoa(nome, cargo, proventos, descontos, liquidoFinal, totalHoras) {
    const totalProv = proventos.reduce((a, p) => a + p.valor, 0);
    const totalDesc = descontos.reduce((a, p) => a + p.valor, 0);
    const linha = (p, neg) => `
      <div class="rec-linha">
        <span class="rec-linha-label">${escHtml(p.label)}${p.meta ? `<span class="rec-linha-meta">${escHtml(p.meta)}</span>` : ''}</span>
        <span class="rec-linha-val${neg ? ' neg' : ''}">${neg ? '- ' : ''}${fmtMoeda(p.valor)}</span>
      </div>`;
    return `
      <div class="rec-hero">
        <div class="rec-hero-nome">${escHtml(nome)}</div>
        <div class="rec-hero-cargo">${escHtml(cargo||'')}</div>
        <div class="rec-hero-data">Referente a ${hoje}</div>
        ${totalHoras > 0 ? `<div class="rec-hero-horas">${totalHoras.toLocaleString('pt-BR')}h trabalhadas</div>` : ''}
      </div>
      <div class="rec-secao">
        <div class="rec-secao-titulo">Proventos</div>
        ${proventos.map(p => linha(p, false)).join('')}
        <div class="rec-secao-sub"><span>Total de Proventos</span><span>${fmtMoeda(totalProv)}</span></div>
      </div>
      ${descontos.length ? `
      <div class="rec-secao">
        <div class="rec-secao-titulo rec-titulo-desc">Descontos</div>
        ${descontos.map(p => linha(p, true)).join('')}
        <div class="rec-secao-sub"><span>Total de Descontos</span><span>- ${fmtMoeda(totalDesc)}</span></div>
      </div>` : ''}
      <div class="rec-liquido">
        <span>Líquido a Receber</span>
        <span>${fmtMoeda(liquidoFinal)}</span>
      </div>`;
  }

  // Texto simples (sem HTML) do mesmo recibo, pro botão de WhatsApp.
  function montarMensagemWhatsApp(nome, cargo, proventos, descontos, liquidoFinal, totalHoras) {
    const linhas = arr => arr.map(p => `${p.label}${p.meta ? ' (' + p.meta + ')' : ''}: ${fmtMoeda(p.valor)}`).join('\n');
    let msg = `*Recibo de Pagamento — Green Wall*\n${nome}${cargo ? ' — ' + cargo : ''}\nReferente a ${hoje}\n`;
    if (totalHoras > 0) msg += `${totalHoras.toLocaleString('pt-BR')}h trabalhadas\n`;
    msg += `\n*Proventos*\n${linhas(proventos)}`;
    if (descontos.length) msg += `\n\n*Descontos*\n${linhas(descontos)}`;
    msg += `\n\n*Líquido a Receber: ${fmtMoeda(liquidoFinal)}*`;
    return msg;
  }

  // Telefone cadastrado do funcionário (pro botão de WhatsApp) — mesma
  // fonte que a lista de Funcionários usa (_todosFunc).
  function telefoneFuncionario(nome) {
    const alvo = (nome || '').trim().normalize('NFC');
    const f = (_todosFunc || []).find(x => (x.nome || '').trim().normalize('NFC') === alvo);
    return f ? (f.telefone || '') : '';
  }

  let encHtml = '';
  if (encData) {
    const quinzena  = (encData.salario || 0) / 2;
    const valorPorServicoEnc = _cfgGeral.valorServicoEncarregado ?? 5;
    const bonus     = valorPorServicoEnc * nServ;
    const { inss: inssEnc, passagens: passagensEnc } = calcularDescontosFixos(encData);
    const adiantEnc = adiantItensOrdenados(encData).reduce((a, it) => a + it.valor, 0);
    const subtotalEnc = Math.round((valorEnc - inssEnc - passagensEnc - adiantEnc) * 100) / 100; // pode ser negativo
    totalLiquidoSoma += Math.max(0, subtotalEnc);
    const descontosEnc = [];
    if (inssEnc > 0) descontosEnc.push({ label: 'INSS', valor: inssEnc });
    if (passagensEnc > 0) descontosEnc.push({ label: 'Passagens', valor: passagensEnc });
    descontosAdiant(encData, subtotalEnc).out.forEach(d => descontosEnc.push(d));
    const proventosEnc = [
      { label: 'Quinzena 50%', valor: quinzena },
      { label: `${nServ} serviço${nServ !== 1 ? 's' : ''} × ${fmtMoeda(valorPorServicoEnc)}`, valor: bonus }
    ];
    const idxEnc = detalhes.length;
    detalhes.push({
      corpo: montarReciboPessoa(encData.nome, 'Encarregado', proventosEnc, descontosEnc, subtotalEnc),
      mensagem: montarMensagemWhatsApp(encData.nome, 'Encarregado', proventosEnc, descontosEnc, subtotalEnc),
      telefone: telefoneFuncionario(encData.nome)
    });
    encHtml = `
      <div class="cp-linha cp-enc" onclick="event.stopPropagation();abrirDetalheComprovante(${idxEnc})">
        <span class="cp-linha-nome">${escHtml(encData.nome)} <span class="cp-cargo">encarregado</span></span>
        <span class="cp-linha-valor"${subtotalEnc < 0 ? ' style="color:#c62828"' : ''}>${fmtMoeda(subtotalEnc)}</span>
      </div>`;
  }
  // Fora da folha (pedido do João, 2026-12-31): inativo ou líquido negativo
  // não entra — mesma regra do fechamento no Caixa (ficaForaDaFolha): vales
  // continuam em aberto e serviços/diárias ficam pra próxima folha.
  const foraFolha = [];
  const foraIds = new Set();
  const gruposHtml = gruposData.map(g => {
    const sub    = g.itens.reduce((a, e) => a + Number(e.valor), 0);
    const { inss, passagens } = calcularDescontosFixos(g.funcionario);
    const adiantPessoa = adiantItensOrdenados(g.funcionario).reduce((a, it) => a + it.valor, 0);
    // Ordena por data: produção primeiro (ordem original), diária depois
    // em ordem cronológica (localId 'dd/mm') — pedido do João, 2026-10-02.
    const chaveDiaMesRecibo = localId => { const [d, m] = String(localId || '').replace(' ½', '').trim().split('/').map(Number); return (m || 0) * 100 + (d || 0); };
    const itensOrdenados = g.itens.slice().sort((a, b) => {
      const aProd = !!a.firestoreLocalId, bProd = !!b.firestoreLocalId;
      if (aProd !== bProd) return aProd ? -1 : 1;
      if (!aProd) return chaveDiaMesRecibo(a.localId) - chaveDiaMesRecibo(b.localId);
      return 0;
    });
    const proventosPessoa = itensOrdenados.map(e => {
      const isProd = !!e.firestoreLocalId;
      return {
        label: `${e.localId} · ${isProd ? nomeExibicaoServico(e.servico, e.servicoId) : e.servico}`,
        valor: Number(e.valor),
        meta: isProd ? (e.dataRegistro || '') : ''
      };
    });
    const descontosPessoa = [];
    if (inss > 0) descontosPessoa.push({ label: 'INSS', valor: inss });
    if (passagens > 0) descontosPessoa.push({ label: 'Passagens', valor: passagens });
    const subtotalPessoa = Math.round((sub - inss - passagens - adiantPessoa) * 100) / 100; // pode ser negativo
    const inativo = (_todosFunc || []).some(x => x.id === g.funcionario.id && x.ativo === false);
    if (inativo || subtotalPessoa < 0) {
      foraFolha.push(`${g.funcionario.nome} (${inativo ? 'inativo' : 'negativo ' + fmtMoeda(subtotalPessoa)})`);
      if (g.funcionario.id) foraIds.add(g.funcionario.id);
      return '';
    }
    descontosAdiant(g.funcionario, subtotalPessoa).out.forEach(d => descontosPessoa.push(d));
    totalLiquidoSoma += Math.max(0, subtotalPessoa); // negativo conta como 0 no total
    const totalHoras = g.itens.reduce((a, e) => a + (Number(e.horas) || 0), 0);
    const idx = detalhes.length;
    detalhes.push({
      corpo: montarReciboPessoa(g.funcionario.nome, g.funcionario.cargo || '', proventosPessoa, descontosPessoa, subtotalPessoa, totalHoras),
      mensagem: montarMensagemWhatsApp(g.funcionario.nome, g.funcionario.cargo || '', proventosPessoa, descontosPessoa, subtotalPessoa, totalHoras),
      telefone: telefoneFuncionario(g.funcionario.nome)
    });
    return `
      <div class="cp-linha" onclick="event.stopPropagation();abrirDetalheComprovante(${idx})">
        <span class="cp-linha-nome">${escHtml(g.funcionario.nome)} <span class="cp-cargo">${escHtml(g.funcionario.cargo||'')}</span></span>
        <span class="cp-linha-valor"${subtotalPessoa < 0 ? ' style="color:#c62828"' : ''}>${fmtMoeda(subtotalPessoa)}</span>
      </div>`;
  }).join('');

  window._cpDetalhes = detalhes;

  const totalLiquido = totalLiquidoSoma; // negativos contam como 0

  // Ajusta pagamentos para tela de sucesso (desconta adiantamento + INSS + passagens por funcionário)
  const pagamentosAjustados = pagamentos.filter(p => !foraIds.has(p.id)).map(p => {
    const { inss, passagens } = calcularDescontosFixos(p);
    const adiantP = adiantItensOrdenados(p).reduce((a, it) => a + it.valor, 0);
    return {
      ...p,
      valor: Math.max(0, p.valor - inss - passagens - adiantP)
    };
  });

  window._sucPag   = pagamentosAjustados;
  window._sucTotal = totalLiquido;

  // Lista e recibo são duas páginas completas, cada uma substituindo o body
  // inteiro (nunca coexistem no DOM) — evita qualquer interação entre o
  // transform/overflow que a auto-escala da lista aplica e o layout da tela
  // de detalhe (já causou o recibo abrir cortado/encolhido incorretamente).
  function renderizarListaComprovante() {
    document.body.innerHTML = `
      <style>
        *{box-sizing:border-box;margin:0;padding:0}
        html,body{height:100%;height:100dvh}
        body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
        .cp-wrap{display:flex;flex-direction:column;height:100dvh;background:#0d1f14;color:#c8e6c9;font-size:0.66rem;cursor:pointer;-webkit-tap-highlight-color:transparent;user-select:none}
        .cp-header{background:linear-gradient(160deg,#1e4d2e 0%,#1a3322 100%);padding:10px 12px 8px;padding-top:max(10px, env(safe-area-inset-top));flex-shrink:0;border-bottom:1px solid rgba(165,214,167,0.15)}
        .cp-title{font-size:0.75rem;font-weight:900;letter-spacing:1.5px;color:#a5d6a7}
        .cp-meta{font-size:0.58rem;color:#4a8a5a;margin-top:2px;display:flex;justify-content:space-between}
        .cp-body{flex:1;overflow-y:auto;padding:7px 10px;background:#ffffff}
        .cp-cargo{font-size:0.56rem;font-weight:400;color:#4a8a5a;text-transform:capitalize;margin-left:5px}
        .cp-linha{display:flex;justify-content:space-between;align-items:center;border:1px solid rgba(76,140,90,0.35);border-radius:5px;margin-bottom:6px;padding:7px 9px;color:#1b5e20;background:#fff}
        .cp-linha:active{background:#f0f0f0}
        .cp-linha.cp-enc{border-color:rgba(76,140,90,0.6);border-width:2px}
        .cp-linha-nome{font-weight:700;font-size:0.68rem}
        .cp-linha-valor{font-weight:800;font-size:0.72rem;white-space:nowrap}
        .cp-footer{background:#0d1f14;padding:10px 12px;display:flex;justify-content:space-between;align-items:center;border-top:1px solid rgba(165,214,167,0.2);flex-shrink:0}
        .cp-total-l{font-size:0.68rem;font-weight:700;letter-spacing:1px;color:#66bb6a}
        .cp-total-v{font-size:1rem;font-weight:900;color:#a5d6a7}
        .cp-print-btn{background:rgba(165,214,167,0.15);border:1px solid rgba(165,214,167,0.4);color:#a5d6a7;
          font-size:0.62rem;font-weight:700;letter-spacing:0.5px;padding:5px 10px;border-radius:6px;cursor:pointer}
        @media print {
          .cp-print-btn, .cp-meta span:last-child { display:none !important }
          body{overflow:visible !important;height:auto !important;background:#fff !important}
          .cp-wrap{transform:none !important;width:auto !important;height:auto !important;overflow:visible !important;background:#fff;color:#000}
          .cp-header{background:#fff !important;border-bottom:1px solid #ccc}
          .cp-title{color:#1b5e20 !important}
          .cp-meta{color:#555 !important}
          .cp-body{overflow:visible !important;background:#fff !important}
          .cp-footer{background:#fff !important;border-top:2px solid #1b5e20}
        }
      </style>
      <div class="cp-wrap" onclick="mostrarSucesso(window._sucPag,window._sucTotal)">
        <div class="cp-header">
          <div class="cp-title">FOLHA DE PAGAMENTO DA PRODUÇÃO</div>
          <div class="cp-meta">
            <span>Emitida em ${hoje} · v${VERSAO}</span>
            <span>toque para continuar →</span>
          </div>
          <button class="cp-print-btn" style="margin-top:6px" onclick="event.stopPropagation();window.print()">🖨 Imprimir</button>
        </div>
        <div class="cp-body">
          ${encHtml}
          ${gruposHtml}
          ${foraFolha.length ? `<div style="padding:6px 10px;font-size:0.72rem;color:#8d6e63">Fora da folha (fica pra próxima, vales em aberto): ${foraFolha.map(escHtml).join(' · ')}</div>` : ''}
        </div>
        <div class="cp-footer">
          <span class="cp-total-l">TOTAL GERAL</span>
          <span class="cp-total-v">${fmtMoeda(totalLiquido)}</span>
        </div>
      </div>`;

    // Auto-escala para caber tudo em uma tela (iOS não permite zoom out manual)
    setTimeout(() => {
      const wrap   = document.querySelector('.cp-wrap');
      const cpBody = document.querySelector('.cp-body');
      if (!wrap) return;
      if (cpBody) { cpBody.style.overflow = 'visible'; cpBody.style.flex = 'none'; }
      wrap.style.height   = 'auto';
      wrap.style.overflow = 'visible';
      const totalH = wrap.scrollHeight;
      const viewH  = window.innerHeight;
      const viewW  = window.innerWidth;
      if (totalH > viewH * 0.98) {
        const scale = viewH / totalH;
        wrap.style.transform       = `scale(${scale.toFixed(4)})`;
        wrap.style.transformOrigin = 'top left';
        wrap.style.width           = `${Math.ceil(viewW / scale)}px`;
        wrap.style.height          = `${totalH}px`;
      }
      document.body.style.overflow = 'hidden';
      document.body.style.height   = `${viewH}px`;
    }, 150);
  }

  window._cpRenderLista = renderizarListaComprovante;
  renderizarListaComprovante();
}

// Página de detalhe (recibo) — substitui o body inteiro em vez de sobrepor
// uma camada por cima da lista, pra não herdar nenhum transform/overflow
// que a lista possa ter aplicado em si mesma (auto-escala acima).
function abrirDetalheComprovante(idx) {
  const d = (window._cpDetalhes || [])[idx];
  if (!d) return;
  document.body.style.overflow = '';
  document.body.style.height   = '';
  document.body.innerHTML = `
    <style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{height:100%;height:100dvh}
      body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#fff}
      .cp-detalhe-page{display:flex;flex-direction:column;height:100dvh}
      .cp-detalhe-header{background:linear-gradient(160deg,#1e4d2e 0%,#1a3322 100%);padding:10px 12px;padding-top:max(10px, env(safe-area-inset-top));display:flex;align-items:center;gap:10px;flex-shrink:0}
      .cp-detalhe-voltar{background:none;border:none;color:#a5d6a7;font-size:0.72rem;font-weight:800;letter-spacing:0.5px;cursor:pointer;padding:5px 6px 5px 0;white-space:nowrap}
      .cp-detalhe-nome-wrap{color:#e8f5e9;font-weight:800;font-size:0.78rem;min-width:0;flex:1}
      .cp-detalhe-zap{background:#25d366;border:none;color:#fff;font-size:0.68rem;font-weight:800;letter-spacing:0.3px;
        cursor:pointer;padding:6px 10px;border-radius:20px;white-space:nowrap;display:flex;align-items:center;gap:5px}
      .cp-detalhe-corpo-wrap{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;width:100%;max-width:560px;align-self:center;box-sizing:border-box}
      #cp-detalhe-corpo{padding:12px 14px 28px;box-sizing:border-box;font-size:0.66rem}
      .cp-cargo{font-size:0.56rem;font-weight:400;color:#4a8a5a;text-transform:capitalize;margin-left:5px}
      .rec-hero{background:linear-gradient(135deg,#1e4d2e 0%,#0d2318 100%);color:#fff;border-radius:12px;
        padding:16px 18px;margin-bottom:12px;position:relative;overflow:hidden}
      .rec-hero::after{content:'GW';position:absolute;right:-4px;bottom:-22px;font-size:5rem;font-weight:900;
        color:rgba(255,255,255,0.06);letter-spacing:-4px;line-height:1}
      .rec-hero-nome{font-size:1.05rem;font-weight:900;color:#fff;position:relative}
      .rec-hero-cargo{font-size:0.66rem;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;
        color:#a5d6a7;margin-top:3px;position:relative}
      .rec-hero-data{font-size:0.6rem;color:#6fae7c;margin-top:8px;position:relative}
      .rec-hero-horas{display:inline-block;margin-top:8px;background:rgba(165,214,167,0.15);border:1px solid rgba(165,214,167,0.35);
        border-radius:20px;padding:4px 12px;font-size:0.64rem;font-weight:800;color:#c8e6c9;position:relative}
      .rec-secao{margin-bottom:10px;border:1px solid rgba(76,140,90,0.25);border-radius:10px;overflow:hidden}
      .rec-secao-titulo{background:#e8f5e9;color:#1b5e20;font-size:0.62rem;font-weight:800;letter-spacing:1.3px;
        text-transform:uppercase;padding:6px 12px}
      .rec-titulo-desc{background:#fdecea;color:#c62828}
      .rec-linha{display:flex;justify-content:space-between;align-items:baseline;padding:6px 12px;
        border-top:1px solid rgba(0,0,0,0.05);font-size:0.68rem;gap:10px;background:#fff}
      .rec-linha-label{color:#333;flex:1;min-width:0}
      .rec-linha-meta{color:#999;font-size:0.58rem;display:block;margin-top:1px}
      .rec-linha-val{font-weight:700;white-space:nowrap;color:#1b5e20}
      .rec-linha-val.neg{color:#c62828}
      .rec-secao-sub{display:flex;justify-content:space-between;padding:7px 12px;background:#f5f5f5;
        font-weight:800;font-size:0.66rem;border-top:1px solid rgba(0,0,0,0.08);color:#333}
      .rec-liquido{background:linear-gradient(135deg,#1e4d2e 0%,#0d2318 100%);border-radius:12px;
        padding:14px 18px;display:flex;justify-content:space-between;align-items:center;margin-top:14px}
      .rec-liquido span:first-child{color:#a5d6a7;font-weight:800;font-size:0.68rem;letter-spacing:1px;text-transform:uppercase}
      .rec-liquido span:last-child{color:#fff;font-weight:900;font-size:1.25rem}
    </style>
    <div class="cp-detalhe-page">
      <div class="cp-detalhe-header">
        <button class="cp-detalhe-voltar" onclick="fecharDetalheComprovante()">← Voltar</button>
        <span class="cp-detalhe-nome-wrap">Recibo de Pagamento</span>
        ${d.telefone ? `<button class="cp-detalhe-zap" onclick="enviarReciboWhatsApp(${idx})">📱 WhatsApp</button>` : ''}
      </div>
      <div class="cp-detalhe-corpo-wrap">
        <div id="cp-detalhe-corpo">${d.corpo}</div>
      </div>
    </div>`;

  // Encolhe a página inteira (cabeçalho + corpo) só se não couber sem
  // rolar — mesma técnica já usada na lista (ver renderizarListaComprovante),
  // mas agora aplicada na página de detalhe como um bloco só, escalando o
  // .cp-detalhe-page (sem max-width próprio) em vez do corpo-wrap (que tem
  // max-width e travaria a compensação de largura, como já aconteceu antes).
  setTimeout(() => {
    const page      = document.querySelector('.cp-detalhe-page');
    const corpoWrap = document.querySelector('.cp-detalhe-corpo-wrap');
    if (!page || !corpoWrap) return;
    corpoWrap.style.overflow = 'visible';
    corpoWrap.style.flex     = 'none';
    page.style.height = 'auto';
    const totalH = page.scrollHeight;
    const viewH  = window.innerHeight;
    const viewW  = window.innerWidth;
    if (totalH > viewH * 0.98) {
      const scale = viewH / totalH;
      page.style.transform       = `scale(${scale.toFixed(4)})`;
      page.style.transformOrigin = 'top left';
      page.style.width           = `${Math.ceil(viewW / scale)}px`;
      page.style.height          = `${totalH}px`;
      document.body.style.overflow = 'hidden';
      document.body.style.height   = `${viewH}px`;
    } else {
      corpoWrap.style.overflow = 'auto';
      corpoWrap.style.flex     = '1';
      page.style.height = '100dvh';
      document.body.style.overflow = '';
      document.body.style.height   = '';
    }
  }, 0);
}
function fecharDetalheComprovante() {
  if (typeof window._cpRenderLista === 'function') window._cpRenderLista();
}

// João pediu pra acompanhar por enquanto — toda vez que o recibo é enviado
// pro funcionário, manda uma cópia da mesma imagem pro número dele também.
// Provisório (ver mensagem do João, sem data de revisão marcada).
const NUMERO_COPIA_JOAO = '81992114764';

// Manda o recibo como IMAGEM direto pro WhatsApp do funcionário, sem abrir
// o WhatsApp — tira um "print" do próprio recibo (html2canvas) e envia via
// Evolution API (Cloud Function enviarReciboWhatsApp), silenciosamente.
async function enviarReciboWhatsApp(idx) {
  const d = (window._cpDetalhes || [])[idx];
  if (!d || !d.telefone) return;
  const el = document.getElementById('cp-detalhe-corpo');
  const btn = document.querySelector('.cp-detalhe-zap');
  if (!el || typeof html2canvas === 'undefined') { alert('Não foi possível gerar a imagem do recibo.'); return; }

  if (btn) { btn.disabled = true; btn.textContent = 'Enviando...'; }

  // Quando o recibo é grande (ex: pintor com muitas diárias), a tela
  // encolhe tudo com transform:scale() pra caber sem rolar (ver
  // abrirDetalheComprovante) — o html2canvas não lida bem com um elemento
  // que tem um ANCESTRAL com transform ativo (achado ao vivo: texto saía
  // sobreposto/cortado na imagem gerada). Desliga o encolhimento antes de
  // capturar e reaplica depois, já que quem está olhando a tela continua
  // precisando do recibo cabendo sem rolar.
  const page = document.querySelector('.cp-detalhe-page');
  const estiloOriginal = page ? {
    transform: page.style.transform, width: page.style.width, height: page.style.height
  } : null;
  if (page && page.style.transform) {
    page.style.transform = 'none';
    page.style.width     = '';
    page.style.height    = '100dvh';
  }

  try {
    const canvas = await html2canvas(el, { backgroundColor: '#ffffff', scale: 2 });
    const imagemBase64 = canvas.toDataURL('image/png');
    const enviarFn = firebase.functions().httpsCallable('enviarReciboWhatsApp');

    await enviarFn({
      telefone: d.telefone, imagemBase64, nomeArquivo: 'recibo.png',
      legenda: d.mensagem || ''
    });
    await enviarFn({
      telefone: NUMERO_COPIA_JOAO, imagemBase64, nomeArquivo: 'recibo.png',
      legenda: `_Cópia — enviado para o funcionário_\n\n${d.mensagem || ''}`
    });

    if (btn) { btn.textContent = '✓ Enviado'; }
  } catch (e) {
    alert('Erro ao enviar pelo WhatsApp: ' + (e.message || e));
    if (btn) { btn.disabled = false; btn.textContent = '📱 WhatsApp'; }
  } finally {
    if (page && estiloOriginal) {
      page.style.transform = estiloOriginal.transform;
      page.style.width     = estiloOriginal.width;
      page.style.height    = estiloOriginal.height;
    }
  }
}

function mostrarSucesso(pagamentos, totalGeral) {
  const linhas = pagamentos.map(p => `
    <div style="display:flex;align-items:center;padding:7px 14px;border-bottom:1px solid rgba(165,214,167,0.1);">
      <div style="flex:1;min-width:0;">
        <span style="font-weight:700;font-size:0.78rem;color:#e8f5e9;">${escHtml(p.nome)}</span>
        <span style="font-size:0.62rem;color:#4a8a5a;margin-left:6px;text-transform:capitalize;">${escHtml(p.cargo)}</span>
      </div>
      <span style="font-size:0.82rem;font-weight:800;color:#a5d6a7;white-space:nowrap;">${fmtMoeda(p.valor)}</span>
    </div>`).join('');

  document.body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100dvh;background:#0d1f14;color:#e8f5e9;
                font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;overflow:hidden;">

      <div style="display:flex;align-items:center;gap:12px;padding:calc(env(safe-area-inset-top, 0px) + 14px) 16px 14px;
                  background:linear-gradient(160deg,#1e4d2e 0%,#1a3322 100%);flex-shrink:0;">
        <a href="https://sistema.gwrevestimentos.com.br/index.html" style="line-height:0;flex-shrink:0;">
          <img src="./Logo-gw.png" style="width:54px;height:54px;object-fit:contain;" />
        </a>
        <span style="font-size:0.95rem;font-weight:800;color:#c8e6c9;letter-spacing:0.5px;">Previsão da Folha de Pagamento</span>
      </div>

      <div style="padding:5px 0 0;background:#1a3322;flex-shrink:0;">
        <div style="padding:4px 14px;font-size:0.57rem;letter-spacing:1.5px;color:#4a8a5a;font-weight:700;">
          RESUMO DE PAGAMENTOS
        </div>
      </div>

      <div style="flex:1;overflow-y:auto;background:#1a3322;">
        ${linhas}
      </div>

      <div style="background:#0d1f14;padding:13px 16px;display:flex;justify-content:space-between;
                  align-items:center;border-top:1px solid rgba(165,214,167,0.2);flex-shrink:0;">
        <span style="font-size:0.72rem;font-weight:700;letter-spacing:1.5px;color:#66bb6a;">TOTAL GERAL</span>
        <span style="font-size:1.15rem;font-weight:900;color:#a5d6a7;">${fmtMoeda(totalGeral)}</span>
      </div>
    </div>`;
  setTimeout(() => window.close(), 6000);
}

// Resolve o ano de um localId 'dd/mm' (a coleção 'diarias' não guarda ano)
// tentando o ano da referência e os vizinhos — mesma lógica usada no
// fechamento (caixa/relatorio.html) pra decidir "esse dia é antes ou
// depois de hoje".
function resolverDataDiaMes(localId, referencia) {
  const [ddStr, mmStr] = String(localId || '').replace(' ½', '').trim().split('/');
  const dd = Number(ddStr), mm = Number(mmStr) - 1;
  if (!dd || isNaN(mm)) return null;
  let melhor = null, menorDiff = Infinity;
  [-1, 0, 1].forEach(deltaAno => {
    const candidato = new Date(referencia.getFullYear() + deltaAno, mm, dd);
    const diff = Math.abs(candidato - referencia);
    if (diff < menorDiff) { menorDiff = diff; melhor = candidato; }
  });
  return melhor;
}

// ── Ver relatório (link direto #relatorio) ────────────────────────────────
// Usa dados ao vivo de entradas (locais + diarias). Se não há folha aberta,
// cai para o último documento salvo em 'folhas'.
async function verRelatorio() {
  let gruposData, nServMapa, totalGeral, valorEncarregado;

  const adiantLista = await buscarAdiantamentosMap();

  const temProducao  = entradas.some(e => e.firestoreLocalId);
  const temDiaristas = _diariasCache.length > 0;

  if (temProducao || temDiaristas) {
    // Folha aberta — lê produção de entradas e diaristas de _diariasCache diretamente
    const grupos = new Map();

    // Produção (entradas com firestoreLocalId)
    entradas.filter(e => e.firestoreLocalId).forEach(e => {
      const key = e.funcionario.id || e.funcionario.nome;
      if (!grupos.has(key)) grupos.set(key, { funcionario: e.funcionario, itens: [] });
      grupos.get(key).itens.push(e);
    });

    // Diaristas (diretamente de _diariasCache — sem depender do timing de sincronizarDiaristas).
    // 'diarias' não tem período fixo: pode já ter dia(s) da quinzena ATUAL
    // (em andamento, ainda não decidida pra nenhum fechamento) sincronizados
    // — exclui esses da prévia, senão ela mostra um valor que o fechamento
    // de verdade não vai bater. Corte pelo INÍCIO da quinzena atual (não por
    // "hoje" direto): comparar com "hoje" reincluía um dia já passado assim
    // que "hoje" avançava um dia (ex: 01/10 reaparecia no dia 02/10) — o
    // início da quinzena só muda no dia 1 e no dia 16 de cada mês, então é
    // um corte estável enquanto a folha atrasada não for fechada. Achado
    // real, 2026-10-02 (mesmo filtro aplicado no fechamento real, em
    // caixa/relatorio.html).
    const quinzenaAtualInicio = inicioForaDaFolhaAberta(_folhasPagasCache);
    _diariasCache.forEach(doc => {
      const func = { id: doc.funcionarioId || '', nome: doc.funcionarioNome, cargo: doc.cargo || '' };
      const key  = doc.funcionarioId || doc.funcionarioNome;
      if (!grupos.has(key)) grupos.set(key, { funcionario: func, itens: [] });
      (doc.dias || []).forEach(d => {
        const dataDia = resolverDataDiaMes(d.localId, quinzenaAtualInicio);
        if (dataDia && dataDia >= quinzenaAtualInicio) return; // quinzena em andamento, não entra
        grupos.get(key).itens.push({
          funcionario: func, firestoreLocalId: '', localId: d.localId,
          servico: labelDiaria(d), valor: d.valor, horas: d.horas || null
        });
      });
    });

    nServMapa        = entradas.filter(e => e.firestoreLocalId).length;
    const totalProd  = [...grupos.values()].reduce((acc, g) => acc + g.itens.reduce((s, e) => s + Number(e.valor), 0), 0);
    valorEncarregado = encarregadoCache
      ? ((encarregadoCache.salario || 0) / 2) + ((_cfgGeral.valorServicoEncarregado ?? 5) * nServMapa) : 0;
    totalGeral       = totalProd + valorEncarregado;
    gruposData       = [...grupos.values()].map(g => ({ funcionario: g.funcionario, itens: g.itens }));
  } else {
    // Sem folha aberta — lê o último documento salvo, descartando itens cujo serviço
    // já não está mais em_pagamento em 'locais' (removido da folha após o fechamento).
    // Se a última folha já foi paga, não há nada em aberto pra mostrar (mesmo
    // comportamento do relatório financeiro, que fica vazio nesse caso).
    try {
      const fSnap = await db.collection('folhas').orderBy('criadoEm', 'desc').limit(1).get();
      if (fSnap.empty || fSnap.docs[0].data().status === 'paga') return;
      const folha   = fSnap.docs[0].data();
      const gList   = folha.grupos || [];

      // Bônus do encarregado recalculado ao vivo (qtd. de serviços em_pagamento atuais)
      nServMapa = Object.values(locaisCache).reduce((acc, local) =>
        acc + (local.servicos || []).filter(s => s.status === 'em_pagamento').length, 0);
      valorEncarregado = encarregadoCache
        ? ((encarregadoCache.salario || 0) / 2) + ((_cfgGeral.valorServicoEncarregado ?? 5) * nServMapa) : 0;

      gruposData = gList.filter(g => !g.isEncarregado).map(g => {
        const itensVivos = (g.itens || []).map(item => {
          if (!item.firestoreLocalId) return item; // diárias de ajudantes (sem local)
          const local = locaisCache[item.firestoreLocalId];
          if (!local) return null;
          const s = (local.servicos || []).find(s =>
            s.nome === item.servico && s.status === 'em_pagamento' &&
            s.funcionario && (s.funcionario.id || s.funcionario.nome) === (g.funcionario.id || g.funcionario.nome));
          if (!s) return null;
          // Recalcula pelo catálogo atual (id primeiro) em vez de confiar
          // no valor congelado salvo na folha (achado real, 2026-09-17:
          // Leonardo André ficou R$300 a menos porque esse caminho —
          // usado ao abrir o relatório sem a folha estar em edição ao
          // vivo — nunca atualizava o valor depois de uma correção de
          // preço no catálogo).
          return { ...item, valor: calcValor(s.nome, (s.funcionario || {}).cargo, s.id, s.valorManual) };
        }).filter(Boolean);
        return { funcionario: g.funcionario, itens: itensVivos };
      }).filter(g => g.itens.length > 0 || buscarAdiantamentoDoFuncionario(adiantLista, g.funcionario).itens.length > 0);

      const totalProd = gruposData.reduce((acc, g) => acc + g.itens.reduce((s, e) => s + Number(e.valor), 0), 0);
      totalGeral = totalProd + valorEncarregado;
    } catch(e) { alert('Erro ao carregar relatório.'); return; }
  }

  const pagamentos = [];
  if (encarregadoCache) pagamentos.push({ id: encarregadoCache.id, nome: encarregadoCache.nome, cargo: encarregadoCache.cargo || 'encarregado', valor: valorEncarregado });
  gruposData.forEach(g => {
    const sub = g.itens.reduce((a, e) => a + Number(e.valor), 0);
    pagamentos.push({ id: g.funcionario.id, nome: g.funcionario.nome, cargo: g.funcionario.cargo || '', valor: sub });
  });

  mostrarComprovante(gruposData, encarregadoCache, valorEncarregado, nServMapa, totalGeral, pagamentos, adiantLista);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
  // Recarrega uma vez quando novo SW assume o controle (nova versão instalada)
  navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload());
}

sincronizarDiariasAjudantesPorPonto();
