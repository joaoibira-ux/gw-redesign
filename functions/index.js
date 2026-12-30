const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten, onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const ExcelJS = require("exceljs");
const sharp = require("sharp");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");
if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();

const anthropicApiKey = defineSecret("ANTHROPIC_API_KEY");
const whatsappToken = defineSecret("WHATSAPP_TOKEN");
const evolutionApiKey = defineSecret("EVOLUTION_API_KEY");
const claudeWorkerKey = defineSecret("CLAUDE_WORKER_KEY");
const WHATSAPP_PHONE_ID = "1090526494154821";
const WHATSAPP_DESTINO = "5581992114764";
const EVOLUTION_API_URL = "http://136.114.108.31:8080";
const EVOLUTION_INSTANCE = "gw";
const EVOLUTION_DESTINATARIOS = ["5581992114764", "5581988310203"];
const EVOLUTION_DESTINATARIOS_ADIANTAMENTO = ["5581992114764", "5581999868043"]; // João + Antônio Neto, encarregado (era Lucas, trocado 2026-10-14)
const EVOLUTION_DESTINATARIOS_REFEICOES = ["5581992114764", "5581991725267"];
// Anne (Contatos: "Ane") — recebe cópia da confirmação quando um documento
// encaminhado ao agente vira lançamento no Contas a Pagar (pedido do João,
// 2026-11-09, tela Desenvolvimento).
const NUMERO_ANNE = "5581988310203";
// Antônio Neto (encarregado) — pode mandar ao número do agente SÓ fotos da
// ficha "Registro de Serviço Realizado"; ficha toda certa é apontada direto
// na folha, sem senha (pedido do João, 2026-11-21). Não passa pelo
// assistente de conversa. Próximo passo combinado: exigir assinaturas na
// ficha (ex.: fiscal da obra).
const NUMERO_FICHAS_ANTONIO = "5581999868043";
// Ordem de envio ESCALONADO do alerta de ponto em aberto (pedido do João,
// 2026-10-14): Welington primeiro, depois Antônio (encarregado), João por
// último — cada um só recebe minutos depois do anterior, não tudo de uma vez
// (ver enviarWhatsAppEvolutionEscalonado).
const EVOLUTION_DESTINATARIOS_PONTO_ESCALONADOS = ["5581993104590", "5581999868043", "5581992114764"];
// DESLIGADO em 2026-09-13: WhatsApp reconectado depois da restrição
// temporária de 2026-09-12 (confirmada oficialmente pelo próprio app,
// "atividade em massa", 4h30 de bloqueio) ter expirado sozinha. Causa
// tratada: lembretePontoIndividual reativada com travas (só dias úteis,
// pula feriado, não manda nada se >5 faltantes de uma vez). Se cair de
// novo, reativar (true) redireciona tudo pro Telegram até resolver.
const WHATSAPP_INDISPONIVEL = false;
// Número da própria instância "gw" (é o WhatsApp pessoal do João, pareado
// como aparelho vinculado — não um número de bot dedicado). O agente via
// WhatsApp só responde na conversa "Mensagens para você mesmo" desse número.
const NUMERO_AGENTE_WHATSAPP = "5581992114764";

// Grupo onde o assistente também responde (além da conversa "Mensagens
// para você mesmo" acima), mas SÓ quando mencionado (@) — pedido do João,
// 2026-10-09. Resolvido pelo nome a cada passada do polling (não hardcoda
// o JID, que muda se o grupo for recriado).
const GRUPO_AGENTE_WHATSAPP_NOME = "sistema gw";

// Como a instância Evolution roda no próprio número pessoal do João (linha
// 34-36 acima), não existe um "contato do bot" de verdade pra mencionar
// dentro do grupo — não dá pra mencionar a si mesmo como gatilho. Por isso
// o João usa o contato "GW 7015" (salvo com esse número) como o "endereço"
// que ele marca no grupo pra acionar o assistente. Resolvido pra LID a cada
// passada via lista de participantes do grupo, porque esse grupo usa
// addressingMode "lid" (WhatsApp manda o mentionedJid como @lid, não como
// número de telefone — achado ao vivo, 2026-10-09).
const NUMERO_MENCAO_AGENTE_GRUPO = "558192247015";

// O JID do WhatsApp às vezes vem sem o "9" extra dos celulares brasileiros
// (ex: 558192114764 em vez de 5581992114764) — normaliza os dois lados antes
// de comparar números, senão a checagem de remetente nunca bate.
function normalizarNumeroBR(n) {
  const digitos = String(n || "").replace(/\D/g, "");
  if (digitos.length === 13 && digitos.startsWith("55") && digitos[4] === "9") {
    return digitos.slice(0, 4) + digitos.slice(5);
  }
  return digitos;
}
const SENHA_ALTERACAO_BANCO = "6535";
const PRECO_CAFE = 10;
const PRECO_ALMOCO = 15;
const CORTE_CAFE_HORAS = 7;
const CORTE_ALMOCO_HORAS = 10.5;

const PROMPT = `Esta imagem é um boletim/planilha de medição de obra (construção civil).

ESTRUTURA DA TABELA (colunas da esquerda para a direita):
ITEM | DESCRIÇÃO | UND | [bloco QUANTIDADES: Prevista no Contrato, Acumulado Anterior, Executado no Período, Acumulado] | PREÇOS UNITÁRIOS | [bloco PREÇOS: Contratado, Acumulado Anterior, Executado no Período, Acumulado] | % EXECUTADO

Abaixo da tabela de itens normalmente existem linhas de resumo, nesta ordem: "TOTAL", "VALORES A DESCONTAR" (geralmente destacada em vermelho) e "A PAGAR".

Extraia um objeto JSON com 4 campos:

1. "itens": para cada linha de item (ex: 1.1, 1.2, 1.12), extraia:
   - "apartamento": o número do item, exatamente como aparece na coluna ITEM (ex: "1.1", "1.12").
   - "servico": o texto da coluna DESCRIÇÃO.
   - "quantidade": o valor da coluna "Executado no Período" DENTRO DO BLOCO QUANTIDADES (m², unidades etc.) — é a 3ª das 4 colunas do bloco QUANTIDADES. Use ponto como separador decimal. Se não houver valor, use 0.
   - "valor": o valor em reais da coluna "Executado no Período" DENTRO DO BLOCO PREÇOS — é a 3ª das 4 colunas do bloco PREÇOS, vem logo depois de "Preços Unitários" e antes da última coluna "Acumulado" do bloco PREÇOS.

   ATENÇÃO: existem DUAS colunas chamadas "Executado no Período" — uma no bloco QUANTIDADES (números pequenos, m²/unidades) e outra no bloco PREÇOS (valores em R$). "quantidade" vem do bloco QUANTIDADES, "valor" vem do bloco PREÇOS. Não confunda com "Acumulado" (última coluna de cada bloco) nem com "Contratado".

   Regras para "itens":
   - "valor" e "quantidade": números decimais (use ponto como separador decimal, sem símbolos e sem separador de milhar).
   - Ignore linhas de cabeçalho e a linha de totais do "ITEM" pai (em negrito, sem descrição própria).
   - Ignore itens cujo "Executado no Período" (no bloco PREÇOS) seja "-", vazio ou igual a 0.

2. "total": o valor da linha "TOTAL", na coluna "Executado no Período" do bloco PREÇOS (geralmente é a soma dos valores de "itens").

3. "descontos": o valor da linha "VALORES A DESCONTAR" (geralmente destacada em vermelho), NA MESMA coluna "Executado no Período" do bloco PREÇOS — não use as colunas Contratado, Acumulado Anterior ou Acumulado dessa linha. Se nessa coluna estiver "-" ou vazio, ou se a linha não existir, use 0.

4. "aPagar": o valor da linha "A PAGAR" (fica logo abaixo de "VALORES A DESCONTAR").

Todos os valores numéricos devem ser números decimais positivos (ponto como separador decimal, sem R$ e sem separador de milhar).

5. "descricaoBoletim": o valor do campo DESCRIÇÃO do cabeçalho do boletim (aparece no topo da folha junto com CNO, EMAIL, MÊS DA MEDIÇÃO). Ex: "Tratamento de superfície". Se não houver, use "".

Retorne APENAS um objeto JSON (sem texto antes ou depois, sem markdown) no seguinte formato:
{"descricaoBoletim":"Tratamento de superfície","itens":[{"apartamento":"1.1","servico":"Revestimento de gesso em pasta (Sala, área e quartos)","quantidade":80.00,"valor":14400.00}], "total":24959.70, "descontos":3352.00, "aPagar":21607.70}

Se não conseguir identificar a tabela, retorne {"descricaoBoletim":"","itens":[],"total":0,"descontos":0,"aPagar":0}.`;

// ── AGENTE GW ──────────────────────────────────────────────────────────────

const TOOLS_GW = [
  {
    name: "conferir_apontamento_producao",
    description: "Confere (SEM gravar nada) o apontamento de produção na folha a partir de uma ficha 'Registro de Serviço Realizado': acha o funcionário, cada apartamento (local) e cada serviço no mapa, e diz pra cada item se pode ser apontado (pendente, valor) ou o motivo de não poder (já na folha, já pago, reservado pra outro, bloqueado no catálogo, funcionário não é de produção, local/serviço não encontrado). Avisa também quando o ponto do dia só tem entrada (aí a saída é gravada automaticamente 4h depois ao apontar). Use SEMPRE antes de apontar_producao_folha e mostre o resultado ao usuário.",
    input_schema: { type: "object", properties: {
        registros: {
          type: "array",
          description: "Um item por bloco da ficha (funcionário + data + bloco). Repasse os dados extraídos da foto, corrigidos pelo usuário se ele pediu.",
          items: {
            type: "object",
            properties: {
              funcionarioNome: { type: "string", description: "Nome do funcionário como escrito na ficha (o sistema acha o cadastro por nome tolerante)." },
              data:            { type: "string", description: "Data do serviço, DD/MM/AAAA." },
              condominio:      { type: "string", description: "K1 (KEL1/KL1) ou K2 (KEL2/KL2)." },
              bloco:           { type: "string", description: "Letra do bloco (ex: G, D)." },
              apartamentos:    { type: "array", items: { type: "string" }, description: "Números dos apartamentos (ex: [\"06\"], [\"03\",\"103\"])." },
              servicos:        { type: "array", items: { type: "string" }, description: "Categorias: tratamento, gesso, massa, textura_teto_sala, textura_teto_wc, textura_parede_wc, pintura_teto, demao1, demao2." },
              rasura:          { type: "boolean", description: "true se esse bloco da ficha tem rasura (riscado, sobrescrito, corretivo) — repassar como veio da leitura." },
              rasuraDescricao: { type: "string", description: "Onde está a rasura." }
            },
            required: ["funcionarioNome", "data", "condominio", "bloco", "apartamentos", "servicos"]
          }
        }
      }, required: ["registros"] }
  },
  {
    name: "apontar_producao_folha",
    description: "Aponta na folha de produção (mapa: status 'Na folha', funcionário e data do registro) os itens de uma ficha 'Registro de Serviço Realizado' — mesmos dados já conferidos com conferir_apontamento_producao e confirmados pelo usuário. A ficha vale INTEIRA ou nada: com rasura ou qualquer item com problema, nada é apontado (o documento tem que ser corrigido ou o mapa alterado pelo responsável). Grava a saída automática (entrada + 4h) quando o ponto do dia só tem entrada. ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: { type: "object", properties: {
        registros: {
          type: "array",
          description: "Um item por bloco da ficha (funcionário + data + bloco). Repasse os dados extraídos da foto, corrigidos pelo usuário se ele pediu.",
          items: {
            type: "object",
            properties: {
              funcionarioNome: { type: "string", description: "Nome do funcionário como escrito na ficha (o sistema acha o cadastro por nome tolerante)." },
              data:            { type: "string", description: "Data do serviço, DD/MM/AAAA." },
              condominio:      { type: "string", description: "K1 (KEL1/KL1) ou K2 (KEL2/KL2)." },
              bloco:           { type: "string", description: "Letra do bloco (ex: G, D)." },
              apartamentos:    { type: "array", items: { type: "string" }, description: "Números dos apartamentos (ex: [\"06\"], [\"03\",\"103\"])." },
              servicos:        { type: "array", items: { type: "string" }, description: "Categorias: tratamento, gesso, massa, textura_teto_sala, textura_teto_wc, textura_parede_wc, pintura_teto, demao1, demao2." },
              rasura:          { type: "boolean", description: "true se esse bloco da ficha tem rasura — repassar como veio da leitura." },
              rasuraDescricao: { type: "string", description: "Onde está a rasura." }
            },
            required: ["funcionarioNome", "data", "condominio", "bloco", "apartamentos", "servicos"]
          }
        },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      }, required: ["registros", "senha"] }
  },
  {
    name: "listar_funcionarios",
    description: "Lista todos os funcionários cadastrados no sistema GW",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "registrar_ponto",
    description: "Registra entrada ou saída de um funcionário no ponto eletrônico. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioId:   { type: "string", description: "ID do funcionário" },
        funcionarioNome: { type: "string", description: "Nome completo do funcionário" },
        tipo:            { type: "string", enum: ["entrada", "saida"] },
        data:            { type: "string", description: "Data YYYY-MM-DD (horário de Brasília). Se omitida, usa a data de hoje." },
        horario:         { type: "string", description: "Horário HH:MM (horário de Brasília). Se omitido, usa a hora atual." },
        senha:           { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["funcionarioId", "funcionarioNome", "tipo", "senha"]
    }
  },
  {
    name: "consultar_ponto",
    description: "Consulta registros de ponto em uma data. Se funcionarioId for omitido, retorna os registros de TODOS os funcionários naquela data (use para perguntas como 'quem bateu ponto hoje' ou 'ponto de todos').",
    input_schema: {
      type: "object",
      properties: {
        funcionarioId: { type: "string", description: "ID do funcionário. Omita para consultar todos os funcionários." },
        data: { type: "string", description: "Data YYYY-MM-DD (padrão: hoje)" }
      }
    }
  },
  {
    name: "consultar_ponto_periodo",
    description: "Consulta registros de ponto em um intervalo de datas (ex: 'essa semana', 'de 21 a 24 de julho', 'semana passada'). Retorna os registros agrupados por dia, incluindo os dias sem nenhum registro. Use esta ferramenta — em vez de chamar consultar_ponto várias vezes ou responder de memória — sempre que o usuário pedir ponto de mais de um dia.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioId: { type: "string", description: "ID do funcionário. Omita para consultar todos os funcionários no período." },
        data_inicio: { type: "string", description: "Data inicial do período, formato YYYY-MM-DD" },
        data_fim: { type: "string", description: "Data final do período, formato YYYY-MM-DD" }
      },
      required: ["data_inicio", "data_fim"]
    }
  },
  {
    name: "ultimo_registro_ponto",
    description: "Busca o último registro de ponto (entrada ou saída, o mais recente independente da data) de um funcionário específico, incluindo data, horário e localização GPS de onde foi registrado (se disponível). Use listar_funcionarios antes para obter o funcionarioId correto. Use para perguntas como 'quando fulano bateu ponto pela última vez' ou 'qual a localização do último ponto de fulano'.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioId: { type: "string", description: "ID do funcionário (obtido via listar_funcionarios)" }
      },
      required: ["funcionarioId"]
    }
  },
  {
    name: "extrato_refeicoes",
    description: "Gera o extrato de refeições (café da manhã e almoço) de um período, baseado nos registros de ponto. Para cada dia do período, conta quantos funcionários registraram a entrada antes das 7h (café da manhã) e quantos registraram antes das 10:30 (almoço — inclui quem já tomou café). Café custa R$10 e almoço R$15 por funcionário. Use quando o usuário pedir 'extrato das refeições', 'gasto com café e almoço' ou similar, em formato de texto/números.",
    input_schema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Data inicial do período, formato YYYY-MM-DD" },
        data_fim:    { type: "string", description: "Data final do período, formato YYYY-MM-DD" }
      },
      required: ["data_inicio", "data_fim"]
    }
  },
  {
    name: "extrato_refeicoes_imagem",
    description: "Gera o extrato de refeições (mesmo cálculo de extrato_refeicoes) como uma imagem PNG estilizada com a logo da GW e envia pelo Telegram, pronta para encaminhar. Use quando o usuário pedir a imagem/arte do extrato, ou para 'enviar pelo Telegram', em vez da versão em texto. Depois de enviar com sucesso, SEMPRE pergunte ao usuário se ele quer registrar esse valor total no Contas a Pagar (ver registrar_pagamento_refeicoes) — a menos que o resultado já traga 'periodosJaPagos' preenchido, caso em que avise antes que esse período (ou parte dele) já foi pago.",
    input_schema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Data inicial do período, formato YYYY-MM-DD" },
        data_fim:    { type: "string", description: "Data final do período, formato YYYY-MM-DD" }
      },
      required: ["data_inicio", "data_fim"]
    }
  },
  {
    name: "extrato_refeicoes_nomes_imagem",
    description: "Gera e envia pelo Telegram a imagem do relatório de refeições de UM dia específico, no mesmo leiaute do relatório automático diário (nome de cada funcionário listado sob CAFÉ DA MANHÃ e ALMOÇO, não só a contagem). Use quando o usuário pedir o relatório de refeições 'com nome de quem comeu' ou de um dia específico (ex: 'manda as refeições de ontem', 'o relatório de refeições de hoje') — diferente de extrato_refeicoes_imagem, que é pra um PERÍODO e mostra só contagem/custo por dia, sem nomes.",
    input_schema: {
      type: "object",
      properties: {
        data: { type: "string", description: "Data do relatório, formato YYYY-MM-DD" }
      },
      required: ["data"]
    }
  },
  {
    name: "extrato_ponto_individual_imagem",
    description: "Gera o extrato de ponto (entrada, saída e horas trabalhadas por dia) de UM funcionário específico num período, como imagem PNG estilizada com a logo da GW (mesmo estilo visual do extrato_refeicoes_imagem) e envia pelo Telegram. Marca automaticamente como FALTA qualquer dia em que outros funcionários bateram ponto e esse não (dias sem ninguém trabalhando, como fim de semana, não contam falta). Saídas fechadas automaticamente pelo sistema às 12h (funcionário esqueceu de bater saída) aparecem marcadas com *, não como horário real. Use listar_funcionarios antes para obter o funcionarioId correto — NUNCA invente um id. Use quando o usuário pedir o relatório/espelho de ponto de uma pessoa específica num período, em imagem ou pelo Telegram.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioId: { type: "string", description: "ID do funcionário (obtido via listar_funcionarios)" },
        data_inicio:   { type: "string", description: "Data inicial do período, formato YYYY-MM-DD" },
        data_fim:      { type: "string", description: "Data final do período, formato YYYY-MM-DD" }
      },
      required: ["funcionarioId", "data_inicio", "data_fim"]
    }
  },
  {
    name: "extrato_folha_funcionario_imagem",
    description: "Gera, como imagem PNG estilizada com a logo da GW (mesmo estilo visual do extrato_refeicoes_imagem), o detalhamento dos itens de UM funcionário numa folha de pagamento (por padrão a mais recente) e envia pelo Telegram. Pra pintor/encarregado mostra local, serviço e data de cada item; pra ajudante pago por diária mostra data e tipo (Diária/Sábado/Repouso Remunerado) — o layout se ajusta sozinho ao que a folha tiver. Se o nome informado bater com mais de um funcionário na folha (ex: 'Paulo' bate com 'Paulo Ricardo' e 'Gustavo Paulo'), a ferramenta retorna erro 'nome_ambiguo' com a lista dos nomes encontrados — NUNCA escolha um dos dois por conta própria, pergunte ao usuário qual e chame de novo com o nome completo.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioNome: { type: "string", description: "Nome (parcial ou completo) do funcionário, como aparece na folha de pagamento" },
        folhaId: { type: "string", description: "ID de uma folha específica (opcional — se omitido, usa a folha mais recente)" }
      },
      required: ["funcionarioNome"]
    }
  },
  {
    name: "extrato_adiantamentos_funcionario_imagem",
    description: "Gera, como imagem PNG estilizada com a logo da GW (mesmo estilo visual do extrato_refeicoes_imagem), a lista dos adiantamentos de UM funcionário — tanto os lançados direto no caixa quanto os solicitados em Funcionários e pagos via Contas a Pagar — e envia pelo Telegram. Por padrão (apenasPagos omitido ou false) mostra só os AINDA EM ABERTO (status 'Aguardando pagamento' ou 'Em aberto' — o que o funcionário ainda deve). Se o usuário pedir especificamente os já pagos/quitados/descontados, chame com apenasPagos:true, que mostra só os com status 'Descontado da folha'. Cada linha mostra data, origem (Caixa ou Contas a Pagar) e status. Se o nome informado bater com mais de um funcionário, a ferramenta retorna erro 'nome_ambiguo' com a lista dos nomes encontrados — NUNCA escolha um por conta própria, pergunte ao usuário qual e chame de novo com o nome completo. Use quando o usuário pedir os adiantamentos, vales ou dívida de um funcionário específico.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioNome: { type: "string", description: "Nome (parcial ou completo) do funcionário" },
        apenasPagos: { type: "boolean", description: "Se true, mostra só os adiantamentos já descontados da folha (quitados). Se omitido ou false (padrão), mostra só os ainda em aberto." }
      },
      required: ["funcionarioNome"]
    }
  },
  {
    name: "enviar_extrato_adiantamentos_whatsapp",
    description: "Gera a mesma imagem de extrato de adiantamentos de UM funcionário (mesmos dados e regras de extrato_adiantamentos_funcionario_imagem — por padrão só os em aberto, ou só os pagos se apenasPagos:true) mas envia por WHATSAPP em vez de Telegram, para OUTRO funcionário/pessoa informado em destinatarioNome — o telefone é buscado automaticamente, primeiro no cadastro de Funcionários e, se o nome não bater com nenhum funcionário, no cadastro de Contatos (pessoas que não são funcionário) — nunca peça o número ao usuário. Sempre manda também uma cópia pro número fixo do responsável pelo sistema, automaticamente. Use quando o usuário pedir explicitamente pra ENVIAR/MANDAR os adiantamentos de alguém PARA outra pessoa por WhatsApp (ex: 'envia pro Lucas os adiantamentos do Leonardo', 'manda por whatsapp pro Marcos os adiantamentos em aberto do Paulo') — se o usuário só pedir a imagem sem dizer pra quem enviar por whatsapp, use extrato_adiantamentos_funcionario_imagem (Telegram) em vez desta. Se funcionarioNome ou destinatarioNome baterem com mais de um nome, retorna erro 'nome_ambiguo' com a lista de nomes encontrados — NUNCA escolha um por conta própria, pergunte ao usuário qual e chame de novo com o nome completo. Se destinatarioNome não bater com ninguém em nenhum dos dois cadastros, retorna 'destinatario_nao_encontrado' — avise o usuário e sugira cadastrar a pessoa em Contatos.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioNome: { type: "string", description: "Nome (parcial ou completo) do funcionário cujos adiantamentos serão mostrados" },
        destinatarioNome: { type: "string", description: "Nome (parcial ou completo) do funcionário que vai RECEBER a mensagem no WhatsApp — o telefone é buscado automaticamente" },
        apenasPagos: { type: "boolean", description: "Se true, mostra só os adiantamentos já descontados da folha (quitados). Se omitido ou false (padrão), mostra só os ainda em aberto." }
      },
      required: ["funcionarioNome", "destinatarioNome"]
    }
  },
  {
    name: "enviar_mensagem_whatsapp_grupo",
    description: "Manda uma mensagem de TEXTO pra um GRUPO de WhatsApp (não uma pessoa) — busca o grupo pelo nome entre os grupos que a instância do WhatsApp da GW participa. Use quando o usuário pedir pra mandar/enviar uma mensagem pra um grupo (ex: 'manda pro grupo da obra: ...', 'envia essa mensagem pro grupo Equipe Pintura'). Se nomeGrupo bater com mais de um grupo, retorna erro 'nome_ambiguo' com a lista de nomes encontrados — NUNCA escolha um por conta própria, pergunte ao usuário qual e chame de novo com o nome completo/exato. Se não bater com nenhum grupo, retorna 'grupo_nao_encontrado'.",
    input_schema: {
      type: "object",
      properties: {
        nomeGrupo: { type: "string", description: "Nome (parcial ou completo) do grupo de WhatsApp" },
        mensagem:  { type: "string", description: "Texto da mensagem a enviar pro grupo" }
      },
      required: ["nomeGrupo", "mensagem"]
    }
  },
  {
    name: "enviar_imagem_whatsapp_grupo",
    description: "Manda uma IMAGEM (foto que o usuário mandou pro assistente, já salva automaticamente com uma URL — ver '[DOCUMENTO RECEBIDO EM IMAGEM]' no histórico) pra um GRUPO de WhatsApp — busca o grupo pelo nome entre os grupos que a instância do WhatsApp da GW participa. Use quando o usuário mandar uma foto e pedir pra repassar/encaminhar/mandar ela pra um grupo (ex: usuário manda uma foto e escreve 'manda isso pro grupo da obra'). NUNCA invente uma imagemUrl — use exatamente a URL que veio no histórico da imagem recebida. Se nomeGrupo bater com mais de um grupo, retorna erro 'nome_ambiguo' com a lista de nomes encontrados — NUNCA escolha um por conta própria, pergunte ao usuário qual e chame de novo. Se não bater com nenhum grupo, retorna 'grupo_nao_encontrado'.",
    input_schema: {
      type: "object",
      properties: {
        imagemUrl: { type: "string", description: "URL exata da imagem (veio no histórico quando a imagem foi recebida — nunca invente)" },
        nomeGrupo: { type: "string", description: "Nome (parcial ou completo) do grupo de WhatsApp" },
        legenda:   { type: "string", description: "Legenda opcional pra acompanhar a imagem" }
      },
      required: ["imagemUrl", "nomeGrupo"]
    }
  },
  {
    name: "relatorio_ponto_hoje_imagem_grupo",
    description: "Gera uma imagem com o resumo de ponto de HOJE de todos os funcionários ativos (quem já bateu entrada, com horário, e quem ainda não bateu) e manda pra um GRUPO de WhatsApp — busca o grupo pelo nome entre os grupos que a instância participa. Use quando o usuário pedir o relatório/resumo de ponto de hoje de todo mundo pra um grupo (ex: 'manda o relatório de ponto de hoje pro grupo da obra'). Se nomeGrupo bater com mais de um grupo, retorna erro 'nome_ambiguo' com a lista de nomes encontrados — NUNCA escolha um por conta própria, pergunte ao usuário qual e chame de novo. Se não bater com nenhum grupo, retorna 'grupo_nao_encontrado'.",
    input_schema: {
      type: "object",
      properties: {
        nomeGrupo: { type: "string", description: "Nome (parcial ou completo) do grupo de WhatsApp" }
      },
      required: ["nomeGrupo"]
    }
  },
  {
    name: "resumir_conversas_grupo_whatsapp",
    description: "Lê as mensagens de TEXTO de um GRUPO de WhatsApp num dia específico (padrão: hoje) e gera um resumo em português dos assuntos tratados — busca o grupo pelo nome entre os grupos que a instância do WhatsApp da GW participa. Se destinatarioNome for informado, ENVIA o resumo por WhatsApp pra essa pessoa (telefone buscado automaticamente, igual enviar_extrato_adiantamentos_whatsapp — primeiro em Funcionários, depois em Contatos) e manda cópia automática pro número fixo do responsável. Se destinatarioNome NÃO for informado, a ferramenta só RETORNA o texto do resumo (no campo 'resumo') pra você mostrar direto na conversa atual — não envia nada por WhatsApp nesse caso. Use quando o usuário pedir um resumo/resumão das conversas de um grupo (ex: 'envia pro Horacio o resumo das conversas de hoje do grupo sistema gw', 'resume o que rolou hoje no grupo da obra', 'o que foi discutido ontem no grupo X'). Se nomeGrupo bater com mais de um grupo, retorna erro 'nome_ambiguo' com a lista de nomes encontrados — NUNCA escolha um por conta própria, pergunte ao usuário qual e chame de novo com o nome completo/exato. Se não bater com nenhum grupo, retorna 'grupo_nao_encontrado'. Se destinatarioNome não bater com ninguém em Funcionários nem Contatos, retorna 'destinatario_nao_encontrado'.",
    input_schema: {
      type: "object",
      properties: {
        nomeGrupo: { type: "string", description: "Nome (parcial ou completo) do grupo de WhatsApp" },
        destinatarioNome: { type: "string", description: "Nome de quem vai RECEBER o resumo por WhatsApp — o telefone é buscado automaticamente. Se omitido, o resumo é só retornado pra ser mostrado na conversa atual, sem enviar nada por WhatsApp." },
        data: { type: "string", description: "Data no formato AAAA-MM-DD. Se omitido, usa o dia de hoje." }
      },
      required: ["nomeGrupo"]
    }
  },
  {
    name: "criar_contato",
    description: "Cadastra UM novo contato (nome + telefone) no cadastro de Contatos do sistema — pessoas que NÃO são funcionário (ex: outro sócio, terceiro). É o cadastro que enviar_extrato_adiantamentos_whatsapp consulta quando o destinatário não é encontrado em Funcionários. Use quando o usuário pedir pra inserir/cadastrar/adicionar um contato (ex: 'Inserir contato: Horacio 81994903673', 'cadastra a Fernanda como contato, número 81999998888'). Se já existir um contato com esse mesmo nome, ATUALIZA o telefone dele em vez de criar um duplicado. Só aceita UM contato por chamada — se o usuário mandar vários de uma vez (ex: 'Inserir contato: Horacio 81994903673, Ane 81988888888, Pedro 81977777777'), chame esta ferramenta uma vez PARA CADA contato da lista. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        nome:     { type: "string", description: "Nome do contato" },
        telefone: { type: "string", description: "Telefone/WhatsApp do contato, com ou sem formatação (ex: '81994903673', '(81) 99490-3673')" },
        obs:      { type: "string", description: "Observação opcional (ex: 'fornecedor', 'cliente')" },
        senha:    { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["nome", "telefone", "senha"]
    }
  },
  {
    name: "registrar_pagamento_refeicoes",
    description: "Cria um lançamento no Contas a Pagar com o valor total do extrato de refeições de um período, e marca esse período como pago (fica registrado pra qualquer consulta futura que envolva esse período, ou parte dele, avisar que já foi pago — evita pagar em dobro). Recalcula o extrato do zero a partir do período informado, não confia em números ditos antes na conversa. ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar. Só chame depois que o usuário confirmar explicitamente que quer registrar (normalmente depois de extrato_refeicoes_imagem).",
    input_schema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Data inicial do período, formato YYYY-MM-DD" },
        data_fim:    { type: "string", description: "Data final do período, formato YYYY-MM-DD" },
        senha:       { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["data_inicio", "data_fim", "senha"]
    }
  },
  {
    name: "consultar_contas_pagar",
    description: "Consulta lançamentos do Contas a Pagar, com filtros opcionais por status ou palavra-chave na descrição. Use antes de editar_conta_pagar pra encontrar o id correto.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filtrar por status: 'aberto' ou 'baixado' (opcional — sem isso, traz os dois)" },
        busca:  { type: "string", description: "Palavra-chave para buscar na descrição (opcional)" }
      }
    }
  },
  {
    name: "editar_conta_pagar",
    description: "Edita a descrição e/ou o valor (ou data/status) de um lançamento já existente no Contas a Pagar. Use consultar_contas_pagar antes para obter o id correto (NUNCA invente um id como '1', '2', '3' — só o id exato retornado por consultar_contas_pagar é válido) e confirme com o usuário qual lançamento é (descrição e valor atuais) antes de aplicar a alteração. Pra marcar como pago/quitado, prefira dar_baixa_conta_pagar (mais direto). ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: {
      type: "object",
      properties: {
        id:        { type: "string", description: "ID do lançamento (obtido via consultar_contas_pagar)" },
        descricao: { type: "string", description: "Nova descrição (opcional, mantém a atual se omitido)" },
        valor:     { type: "number", description: "Novo valor (opcional, mantém o atual se omitido)" },
        data:      { type: "string", description: "Nova data DD/MM/YYYY (opcional, mantém a atual se omitido)" },
        status:    { type: "string", description: "Novo status: 'aberto' ou 'baixado' (opcional, mantém o atual se omitido)" },
        senha:     { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "dar_baixa_conta_pagar",
    description: "Marca UM lançamento do Contas a Pagar como pago (status 'baixado'). Use quando o usuário pedir pra 'dar baixa', 'marcar como pago' ou 'quitar' um lançamento. Use consultar_contas_pagar ANTES pra obter o id real (NUNCA invente um id como '1', '2', '3' — só o id exato retornado por consultar_contas_pagar é válido) e confirme com o usuário qual lançamento é (descrição e valor) antes de aplicar. Se o usuário pedir baixa em MAIS DE UM lançamento, chame esta ferramenta UMA VEZ PARA CADA um deles, com o id real de cada — nunca responda como se tivesse dado baixa em algo sem ter chamado a ferramenta pra aquele item específico. ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: {
      type: "object",
      properties: {
        id:    { type: "string", description: "ID do lançamento (obtido via consultar_contas_pagar — nunca invente)" },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "excluir_conta_pagar",
    description: "Exclui PERMANENTEMENTE um lançamento do Contas a Pagar (remove o documento — não é reversível). Use consultar_contas_pagar ANTES pra obter o id real (NUNCA invente um id como '1', '2', '3' — só o id exato retornado por consultar_contas_pagar é válido) e confirme com o usuário a descrição e o valor do lançamento antes de excluir, deixando claro que é definitivo. Se o usuário só quer marcar como pago (não excluir de vez), use dar_baixa_conta_pagar. ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: {
      type: "object",
      properties: {
        id:    { type: "string", description: "ID do lançamento (obtido via consultar_contas_pagar — nunca invente)" },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "registrar_boleto_contas_pagar",
    description: "Cria um lançamento no Contas a Pagar a partir de um boleto em PDF recebido pelo WhatsApp, incluindo o link do PDF anexado. Use SOMENTE depois que o usuário confirmar (corrigindo se necessário) a descrição, o valor e a data de vencimento que foram extraídos automaticamente do PDF — nunca chame com dados que o usuário não confirmou. O campo boletoUrl deve ser exatamente o valor recebido na mensagem do sistema (nunca invente, altere ou omita essa URL — é o link permanente do PDF já salvo no Storage). ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: {
      type: "object",
      properties: {
        descricao:         { type: "string", description: "Descrição do lançamento (ex: nome do beneficiário/cedente do boleto), confirmada ou corrigida pelo usuário." },
        valor:             { type: "number", description: "Valor do boleto em reais, confirmado ou corrigido pelo usuário." },
        data:              { type: "string", description: "Data de vencimento no formato DD/MM/AAAA, confirmada ou corrigida pelo usuário." },
        boletoUrl:         { type: "string", description: "URL permanente do PDF do boleto no Cloud Storage — repassar EXATAMENTE como recebida na mensagem do sistema, nunca alterar." },
        boletoNomeArquivo: { type: "string", description: "Nome original do arquivo PDF (opcional)." },
        senha:             { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["descricao", "valor", "data", "boletoUrl", "senha"]
    }
  },
  {
    name: "anexar_boleto_conta_pagar",
    description: "Anexa o PDF de um boleto recebido pelo WhatsApp a um lançamento JÁ EXISTENTE no Contas a Pagar, em vez de criar um lançamento novo (pra criar um novo, use registrar_boleto_contas_pagar). Use consultar_contas_pagar antes para listar os lançamentos em aberto e obter o id correto (NUNCA invente um id) — mostre a lista ao usuário e confirme qual lançamento é antes de aplicar. Se o vencimento do boleto (data) for diferente da data que o lançamento já tinha, a data do lançamento é atualizada para a do boleto automaticamente. O campo boletoUrl deve ser exatamente o valor recebido na mensagem do sistema (nunca invente, altere ou omita essa URL). ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: {
      type: "object",
      properties: {
        id:                { type: "string", description: "ID do lançamento já existente (obtido via consultar_contas_pagar)" },
        data:              { type: "string", description: "Data de vencimento do boleto, DD/MM/AAAA, confirmada ou corrigida pelo usuário. Se vier diferente da data atual do lançamento, o lançamento é atualizado pra essa data." },
        boletoUrl:         { type: "string", description: "URL permanente do PDF do boleto no Cloud Storage — repassar EXATAMENTE como recebida na mensagem do sistema, nunca alterar." },
        boletoNomeArquivo: { type: "string", description: "Nome original do arquivo PDF (opcional)." },
        senha:             { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "boletoUrl", "senha"]
    }
  },
  {
    name: "consultar_contas_receber",
    description: "Consulta lançamentos do Contas a Receber, com filtros opcionais por status ou palavra-chave na descrição. Use antes de editar_conta_receber, dar_baixa_conta_receber ou excluir_conta_receber pra encontrar o id correto.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filtrar por status: 'aberto' ou 'baixado' (opcional — sem isso, traz os dois)" },
        busca:  { type: "string", description: "Palavra-chave para buscar na descrição (opcional)" }
      }
    }
  },
  {
    name: "criar_conta_receber",
    description: "Cria um novo lançamento no Contas a Receber. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        data:      { type: "string", description: "Data do lançamento no formato DD/MM/YYYY" },
        descricao: { type: "string", description: "Descrição do lançamento (ex: nome de quem vai pagar)" },
        valor:     { type: "number", description: "Valor em reais" },
        senha:     { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["data", "descricao", "valor", "senha"]
    }
  },
  {
    name: "editar_conta_receber",
    description: "Edita a descrição, o valor e/ou a data de um lançamento já existente no Contas a Receber. Use consultar_contas_receber antes para obter o id correto (NUNCA invente um id como '1', '2', '3' — só o id exato retornado por consultar_contas_receber é válido) e confirme com o usuário qual lançamento é (descrição e valor atuais) antes de aplicar a alteração. Pra marcar como recebido, prefira dar_baixa_conta_receber (mais direto). ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: {
      type: "object",
      properties: {
        id:        { type: "string", description: "ID do lançamento (obtido via consultar_contas_receber)" },
        descricao: { type: "string", description: "Nova descrição (opcional, mantém a atual se omitido)" },
        valor:     { type: "number", description: "Novo valor (opcional, mantém o atual se omitido)" },
        data:      { type: "string", description: "Nova data DD/MM/YYYY (opcional, mantém a atual se omitido)" },
        senha:     { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "dar_baixa_conta_receber",
    description: "Marca UM lançamento do Contas a Receber como recebido (status 'baixado'). Use quando o usuário pedir pra 'dar baixa', 'marcar como recebido' ou 'quitar' um lançamento. Use consultar_contas_receber ANTES pra obter o id real (NUNCA invente um id como '1', '2', '3' — só o id exato retornado por consultar_contas_receber é válido) e confirme com o usuário qual lançamento é (descrição e valor) antes de aplicar. Se o usuário pedir baixa em MAIS DE UM lançamento, chame esta ferramenta UMA VEZ PARA CADA um deles, com o id real de cada — nunca responda como se tivesse dado baixa em algo sem ter chamado a ferramenta pra aquele item específico. ALTERA O BANCO DE DADOS: exige senha de autorização, peça ao usuário antes de chamar.",
    input_schema: {
      type: "object",
      properties: {
        id:    { type: "string", description: "ID do lançamento (obtido via consultar_contas_receber — nunca invente)" },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "excluir_conta_receber",
    description: "Exclui um lançamento do Contas a Receber já existente. Use consultar_contas_receber antes para obter o id correto e confirme com o usuário qual lançamento é (descrição e valor) antes de excluir. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        id:    { type: "string", description: "ID do lançamento (obtido via consultar_contas_receber)" },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "cancelar_ponto",
    description: "Cancela (exclui) um registro de ponto já existente. Use consultar_ponto antes para obter o id do registro correto. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        id:    { type: "string", description: "ID do registro de ponto (obtido via consultar_ponto)" },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "editar_ponto",
    description: "Edita um registro de ponto já existente (tipo, data e/ou horário). Use consultar_ponto antes para obter o id do registro correto e confirme com o usuário o que vai mudar antes de aplicar. Internamente substitui o registro antigo por um novo e mantém um histórico da alteração. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        id:      { type: "string", description: "ID do registro de ponto a editar (obtido via consultar_ponto)" },
        tipo:    { type: "string", enum: ["entrada", "saida"], description: "Novo tipo (omita para manter o atual)" },
        data:    { type: "string", description: "Nova data YYYY-MM-DD (omita para manter a atual)" },
        horario: { type: "string", description: "Novo horário HH:MM (omita para manter o atual)" },
        senha:   { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "listar_servicos",
    description: "Lista todos os serviços cadastrados no sistema GW com seus preços (M.d.o, Medição, Material). Use antes de editar_servico para obter o id do serviço correto.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "editar_servico",
    description: "Edita os preços (mdo, medicao, material) ou observação de um serviço cadastrado. Use listar_servicos antes para obter o id correto. Atualiza também os valores da folha de pagamento aberta, se houver. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        id:       { type: "string", description: "ID do serviço (obtido via listar_servicos)" },
        mdo:      { type: "number", description: "Novo valor de M.d.o / Apt. em reais (omita para não alterar)" },
        medicao:  { type: "number", description: "Novo valor de Medição / Apt. em reais (omita para não alterar)" },
        material: { type: "number", description: "Novo valor de Material / Apt. em reais (omita para não alterar)" },
        obs:      { type: "string", description: "Nova observação (omita para não alterar)" },
        senha:    { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "consultar_caixa",
    description: "Consulta lançamentos do caixa (entradas e saídas) com filtros opcionais por período, origem ou palavra-chave na descrição. Também calcula saldo.",
    input_schema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Data inicial DD/MM/YYYY (opcional)" },
        data_fim:    { type: "string", description: "Data final DD/MM/YYYY (opcional)" },
        origem:      { type: "string", description: "Filtrar por origem (ex: JOAO, CEF, ANE) — opcional" },
        busca:       { type: "string", description: "Palavra-chave para buscar na descrição — opcional" },
        resumo:      { type: "boolean", description: "Se true, retorna apenas totais (entradas, saídas, saldo) sem listar cada lançamento" }
      }
    }
  },
  {
    name: "criar_lancamento_caixa",
    description: "Cria um novo lançamento no caixa (entrada ou saída). ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        data:      { type: "string", description: "Data do lançamento no formato DD/MM/YYYY" },
        origem:    { type: "string", description: "Origem do lançamento (ex: JOAO, ANE, CEF)" },
        descricao: { type: "string", description: "Descrição do lançamento" },
        entrada:   { type: "number", description: "Valor de entrada (0 se for uma saída)" },
        saida:     { type: "number", description: "Valor de saída (0 se for uma entrada)" },
        senha:     { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["data", "origem", "descricao", "senha"]
    }
  },
  {
    name: "editar_lancamento_caixa",
    description: "Edita um lançamento do caixa já existente. Use consultar_caixa antes para obter o id do lançamento correto. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        id:        { type: "string", description: "ID do lançamento (obtido via consultar_caixa)" },
        data:      { type: "string", description: "Nova data DD/MM/YYYY (opcional, mantém se omitido)" },
        origem:    { type: "string", description: "Nova origem (opcional)" },
        descricao: { type: "string", description: "Nova descrição (opcional)" },
        entrada:   { type: "number", description: "Novo valor de entrada (opcional)" },
        saida:     { type: "number", description: "Novo valor de saída (opcional)" },
        senha:     { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "excluir_lancamento_caixa",
    description: "Exclui um lançamento do caixa já existente. Use consultar_caixa antes para obter o id do lançamento correto. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        id:    { type: "string", description: "ID do lançamento (obtido via consultar_caixa)" },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["id", "senha"]
    }
  },
  {
    name: "gerar_planilha_medicoes",
    description: "Gera uma planilha Excel (.xlsx) com o resumo e os itens dos boletins de medição BM01 até BM09 (ignora boletins de Tratamento de Superfície / BMT) e envia o arquivo pelo Telegram.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "gerar_planilha_mapa",
    description: "Gera uma planilha Excel (.xlsx) com os serviços concluídos do Mapa de Obra (bloco, apartamento, serviço, executor, data e valor pago) e envia o arquivo pelo Telegram.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "consultar_servicos_funcionario",
    description: "Consulta os serviços executados por um funcionário no Mapa de Obra. Também pode filtrar por local/apartamento.",
    input_schema: {
      type: "object",
      properties: {
        funcionarioNome: { type: "string", description: "Nome (parcial ou completo) do funcionário. Opcional se local for informado." },
        local: { type: "string", description: "Identificação do local/apartamento (ex: BM 06, BM06, BM006 — todas as variações funcionam)" },
        status: { type: "string", enum: ["concluido", "em_pagamento", "todos"], description: "Filtro de status (padrão: concluido)" }
      }
    }
  },
  {
    name: "criar_local",
    description: "Cadastra um ou mais locais (apartamentos) novos no Mapa de Obra, todos seguindo o mesmo padrão dos locais já existentes: cada um recebe automaticamente TODOS os serviços atualmente cadastrados no sistema (ver listar_servicos), com status inicial 'pendente'. NUNCA atribua só um subconjunto de serviços — o padrão de todo local existente é a lista completa. Identificações que já existem são ignoradas (não duplicam) e informadas separadamente no resultado. CRÍTICO: se o usuário pedir para criar um 'bloco', 'prédio' ou várias unidades de uma vez (ex: 'cria o bloco C', 'cadastra os apartamentos do B') sem informar a lista exata de identificações, NÃO invente uma identificação genérica (ex: só 'C' ou 'Bloco C') nem presuma a numeração — pergunte antes quantos apartamentos tem e qual a identificação exata de cada um (ex: 'C01 a C20'?). CRÍTICO: toda identificação de apartamento DEVE começar com o prefixo do condomínio — 'K1' (KEL1) ou 'K2' (KEL2) — seguido da letra do bloco e do número (ex: 'K1C01', nunca só 'C01'). KEL1 e KEL2 são condomínios distintos que podem ter blocos de mesma letra (ex: já existe um Bloco C em KEL2 — K2C01 etc.), e sem o prefixo o Mapa de Obra não consegue separar um do outro nem mostrar o rótulo certo (vira só 'BLOCO C' em vez de 'KEL1 BLOCO C'). Se o usuário não disser de qual condomínio (KEL1 ou KEL2) é o bloco, pergunte antes de criar. Só chame esta ferramenta depois de ter a lista completa e explícita de identificações, já com o prefixo correto. ALTERA O BANCO DE DADOS: exige o campo senha, que deve ser pedido ao usuário antes de chamar esta ferramenta.",
    input_schema: {
      type: "object",
      properties: {
        identificacoes: {
          type: "array",
          items: { type: "string" },
          description: "Lista das identificações/códigos dos locais a criar, SEMPRE com o prefixo do condomínio (K1 ou K2) antes da letra do bloco, ex: ['K1C01','K1C02','K1C03'] (cada uma é salva em maiúsculas). Para criar só um local, use uma lista com um único item."
        },
        area:  { type: "number", description: "Área em m², aplicada a todos os locais desta chamada (opcional, padrão 0 se omitido)" },
        tipo:  { type: "string", description: "Tipo dos locais (opcional — padrão e único tipo em uso hoje é 'Apartamento')" },
        senha: { type: "string", description: "Senha de autorização para alterar o banco de dados. Deve ser pedida ao usuário antes de chamar esta ferramenta." }
      },
      required: ["identificacoes", "senha"]
    }
  }
];

function normCodigo(s) {
  // normaliza "BM 06", "BM06", "BM006", "Bm 06" → "bm6"
  return String(s).toLowerCase()
    .replace(/\s+/g, "")                      // remove espaços
    .replace(/([a-z]+)0*(\d+)/g, "$1$2");     // remove zeros à esquerda do número
}

// Retorna o número do boletim (1-9) se "nome" for BM01..BM09 (com ou sem zero à
// esquerda, com ou sem espaço). "BMT..." nunca casa, pois exige "bm" seguido
// direto de dígito/espaço/zero — não de "t".
function numeroBM(nome) {
  const m = String(nome || "").trim().match(/^bm\s*0*([1-9])\b/i);
  return m ? Number(m[1]) : null;
}

function ehTratamentoMedicao(m) {
  if ((m.itens || []).some(it => it.apartamento === "1.0")) return true;
  return /^bmt/i.test(m.nome || "");
}

// Mesmo bot/chat já usados para o relatório do caixa (caixa/relatorio.html).
const TELEGRAM_BOT_TOKEN = "7469790318:AAEFzcPeS_MG6vvmKrhiZjVWXv1m9J0PTk4";
const TELEGRAM_CHAT_ID = "1672059919";

async function enviarDocumentoTelegram(buffer, filename, caption) {
  const form = new FormData();
  form.append("chat_id", TELEGRAM_CHAT_ID);
  form.append("document", new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), filename);
  form.append("caption", caption);

  const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendDocument`, {
    method: "POST",
    body: form
  });
  const result = await resp.json().catch(() => null);
  if (!resp.ok || !result || !result.ok) {
    console.error("Erro ao enviar documento Telegram:", resp.status, JSON.stringify(result).slice(0, 500));
    throw new Error("Falha ao enviar documento pelo Telegram: " + (result?.description || `status ${resp.status}`));
  }
  return result;
}

async function enviarTextoTelegram(texto) {
  const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: texto })
  });
  const result = await resp.json().catch(() => null);
  if (!resp.ok || !result || !result.ok) {
    console.error("Erro ao enviar texto Telegram:", resp.status, JSON.stringify(result).slice(0, 500));
    throw new Error("Falha ao enviar mensagem pelo Telegram: " + (result?.description || `status ${resp.status}`));
  }
  return result;
}

async function enviarFotoTelegram(buffer, filename, caption) {
  const form = new FormData();
  form.append("chat_id", TELEGRAM_CHAT_ID);
  form.append("photo", new Blob([buffer], { type: "image/png" }), filename);
  form.append("caption", caption);

  const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form
  });
  const result = await resp.json().catch(() => null);
  if (!resp.ok || !result || !result.ok) {
    console.error("Erro ao enviar foto Telegram:", resp.status, JSON.stringify(result).slice(0, 500));
    throw new Error("Falha ao enviar imagem pelo Telegram: " + (result?.description || `status ${resp.status}`));
  }
  return result;
}

// ── Extrato de refeições ────────────────────────────────────────────────

// Períodos de refeição já registrados como pagos (coleção "refeicoesPagas")
// se sobrepõem ao período pedido agora — compara datas YYYY-MM-DD como
// string, que ordena/compara igual a data real nesse formato. Firestore não
// permite range em dois campos diferentes na mesma query, então filtra só
// por dataFim no banco e o resto (dataInicio <= data_fim) em JS — a coleção
// é pequena (1 registro por período fechado), sem custo relevante.
async function verificarSobreposicaoPagamento(data_inicio, data_fim) {
  const snap = await db.collection("refeicoesPagas")
    .where("dataFim", ">=", data_inicio)
    .get();
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(r => r.dataInicio <= data_fim);
}

async function calcularExtratoRefeicoes(data_inicio, data_fim) {
  const inicio = new Date(data_inicio + "T00:00:00-03:00");
  const fim    = new Date(data_fim + "T23:59:59-03:00");

  const snap = await db.collection("pontos")
    .where("tipo", "==", "entrada")
    .where("timestamp", ">=", inicio)
    .where("timestamp", "<=", fim)
    .orderBy("timestamp")
    .get();

  // Agrupa por dia (fuso de Brasília) e guarda só a entrada mais cedo de
  // cada funcionário naquele dia — evita contar duas vezes se houver
  // mais de um registro de entrada no mesmo dia.
  const porDia = {};
  snap.docs.forEach(d => {
    const p = d.data();
    const ts = p.timestamp.toDate();
    const diaKey = ts.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    // Refeitório não funciona mais aos fins de semana — mesmo que o
    // funcionário trabalhe e bata ponto, sábado/domingo não contam
    // refeição nenhuma.
    const diaSemana = new Date(diaKey + "T12:00:00-03:00").getDay();
    if (diaSemana === 0 || diaSemana === 6) return;
    if (!porDia[diaKey]) porDia[diaKey] = {};
    const atual = porDia[diaKey][p.funcionarioId];
    if (atual === undefined || ts.getTime() < atual) porDia[diaKey][p.funcionarioId] = ts.getTime();
  });

  let totalCafe = 0, totalAlmoco = 0;
  const dias = Object.keys(porDia).sort().map(diaKey => {
    let cafe = 0, almoco = 0;
    Object.values(porDia[diaKey]).forEach(ms => {
      const horaLocal = new Date(ms).toLocaleTimeString("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false });
      const [h, m] = horaLocal.split(":").map(Number);
      const horaDecimal = h + m / 60;
      if (horaDecimal < CORTE_CAFE_HORAS)   cafe++;
      if (horaDecimal < CORTE_ALMOCO_HORAS) almoco++;
    });
    totalCafe   += cafe;
    totalAlmoco += almoco;
    const [ano, mes, dia] = diaKey.split("-");
    return {
      data: `${dia}/${mes}/${ano}`,
      cafeManha: cafe,
      almoco,
      custoCafe: cafe * PRECO_CAFE,
      custoAlmoco: almoco * PRECO_ALMOCO,
      custoDia: cafe * PRECO_CAFE + almoco * PRECO_ALMOCO
    };
  });

  const periodosJaPagos = await verificarSobreposicaoPagamento(data_inicio, data_fim);

  return {
    periodo: { inicio: data_inicio, fim: data_fim },
    precoCafe: PRECO_CAFE,
    precoAlmoco: PRECO_ALMOCO,
    dias,
    totais: {
      cafeManha: totalCafe,
      almoco: totalAlmoco,
      custoCafe: totalCafe * PRECO_CAFE,
      custoAlmoco: totalAlmoco * PRECO_ALMOCO,
      custoGeral: totalCafe * PRECO_CAFE + totalAlmoco * PRECO_ALMOCO
    },
    // presente e não-vazio quando parte (ou tudo) desse período já foi
    // registrado como pago antes — o assistente deve avisar o usuário.
    periodosJaPagos: periodosJaPagos.map(p => ({
      dataInicio: p.dataInicio, dataFim: p.dataFim, valorPago: p.custoTotal
    }))
  };
}

function construirSVGExtrato(dados, logoBase64) {
  const fmt = v => "R$ " + v.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const fmtDataBR = iso => iso.split("-").reverse().join("/");

  const LARGURA = 800;
  const PAD = 44;
  const ALT_HEADER = 200;
  const ALT_LINHA = 48;
  const ALT_TABELA_HEADER = 40;
  const ALT_TOTAIS = 150;
  const ALT_FOOTER = 50;

  const ALTURA = ALT_HEADER + ALT_TABELA_HEADER + dados.dias.length * ALT_LINHA + ALT_TOTAIS + ALT_FOOTER + PAD;

  const larguraTabela = LARGURA - PAD * 2;
  const colData = PAD + 24;
  const colCafe = PAD + larguraTabela * 0.46;
  const colAlmoco = PAD + larguraTabela * 0.68;
  const colCusto = PAD + larguraTabela - 24;

  let y = ALT_HEADER;

  const headerTabela = `
    <text x="${colData}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">DATA</text>
    <text x="${colCafe}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">CAFÉ</text>
    <text x="${colAlmoco}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">ALMOÇO</text>
    <text x="${colCusto}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="end">CUSTO</text>
    <line x1="${PAD}" y1="${y + 36}" x2="${PAD + larguraTabela}" y2="${y + 36}" stroke="rgba(165,214,167,0.25)" stroke-width="1"/>
  `;
  y += ALT_TABELA_HEADER;

  const linhas = dados.dias.map((d, i) => {
    const bg = i % 2 === 0 ? "rgba(255,255,255,0.035)" : "transparent";
    const rowY = y;
    const linha = `
      <rect x="${PAD}" y="${rowY}" width="${larguraTabela}" height="${ALT_LINHA}" fill="${bg}" rx="10"/>
      <text x="${colData}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${d.data}</text>
      <text x="${colCafe}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${d.cafeManha}</text>
      <text x="${colAlmoco}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${d.almoco}</text>
      <text x="${colCusto}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" font-weight="600" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmt(d.custoDia)}</text>
    `;
    y += ALT_LINHA;
    return linha;
  }).join("");

  const totaisY = y + 20;
  const totaisAltura = ALT_TOTAIS - 20;
  const blocoTotais = `
    <rect x="${PAD}" y="${totaisY}" width="${larguraTabela}" height="${totaisAltura}" rx="16" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${totaisY + 34}" font-size="14" font-weight="700" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">TOTAL DO PERÍODO</text>

    <text x="${PAD + 28}" y="${totaisY + 66}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">Café da manhã</text>
    <text x="${PAD + 28}" y="${totaisY + 88}" font-size="20" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${dados.totais.cafeManha} <tspan font-size="13" fill="#8fbf99" font-weight="400">(${fmt(dados.totais.custoCafe)})</tspan></text>

    <text x="${PAD + larguraTabela * 0.36}" y="${totaisY + 66}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">Almoço</text>
    <text x="${PAD + larguraTabela * 0.36}" y="${totaisY + 88}" font-size="20" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${dados.totais.almoco} <tspan font-size="13" fill="#8fbf99" font-weight="400">(${fmt(dados.totais.custoAlmoco)})</tspan></text>

    <line x1="${PAD + larguraTabela * 0.66}" y1="${totaisY + 20}" x2="${PAD + larguraTabela * 0.66}" y2="${totaisY + totaisAltura - 20}" stroke="rgba(165,214,167,0.3)" stroke-width="1"/>

    <text x="${PAD + larguraTabela - 28}" y="${totaisY + 40}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif" text-anchor="end">TOTAL GERAL</text>
    <text x="${PAD + larguraTabela - 28}" y="${totaisY + 74}" font-size="30" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmt(dados.totais.custoGeral)}</text>
  `;

  const footerY = totaisY + totaisAltura + 34;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Extrato de Refeições • Sistema GW • Gerado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>

  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>

  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="26" font-weight="800" letter-spacing="3" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">GREEN WALL</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="4" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">EXTRATO DE REFEIÇÕES</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 82}" font-size="14" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${fmtDataBR(dados.periodo.inicio)} a ${fmtDataBR(dados.periodo.fim)}</text>

  ${headerTabela}
  ${linhas}
  ${blocoTotais}
  ${footer}
</svg>`;
}

async function gerarImagemExtrato(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGExtrato(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// ── Refeições de hoje, com nomes (relatório diário 9:59, seg-sex) ────────
// Diferente de calcularExtratoRefeicoes (que só soma quantidades, pra caber
// períodos longos sem poluir a imagem), esta função é sempre de 1 dia só e
// traz os nomes de quem tomou café/almoço — pensada especificamente pra
// imagem do relatório diário via WhatsApp.
async function calcularRefeicoesHojeComNomes(hojeISO) {
  const inicio = new Date(hojeISO + "T00:00:00-03:00");
  const fim    = new Date(hojeISO + "T23:59:59-03:00");

  const [snap, funcSnap] = await Promise.all([
    db.collection("pontos")
      .where("tipo", "==", "entrada")
      .where("timestamp", ">=", inicio)
      .where("timestamp", "<=", fim)
      .orderBy("timestamp")
      .get(),
    db.collection("funcionarios").get()
  ]);

  // "tomaCafeObra"/"almocaObra" ausentes (cadastro antigo, de antes desses
  // checkboxes existirem) contam como marcados — só ficam de fora se
  // alguém desmarcar explicitamente em Funcionários.
  const prefFuncionario = {};
  funcSnap.docs.forEach(d => {
    const f = d.data();
    prefFuncionario[d.id] = { tomaCafeObra: f.tomaCafeObra !== false, almocaObra: f.almocaObra !== false };
  });

  // Só a entrada mais cedo de cada funcionário no dia.
  const porFuncionario = {};
  snap.docs.forEach(d => {
    const p = d.data();
    const ts = p.timestamp.toDate().getTime();
    const atual = porFuncionario[p.funcionarioId];
    if (!atual || ts < atual.ts) porFuncionario[p.funcionarioId] = { ts, nome: p.funcionarioNome || "?" };
  });

  const cafeNomes = [], almocoNomes = [];
  Object.entries(porFuncionario).forEach(([funcionarioId, { ts, nome }]) => {
    const horaLocal = new Date(ts).toLocaleTimeString("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false });
    const [h, m] = horaLocal.split(":").map(Number);
    const horaDecimal = h + m / 60;
    const pref = prefFuncionario[funcionarioId] || { tomaCafeObra: true, almocaObra: true };
    if (horaDecimal < CORTE_CAFE_HORAS   && pref.tomaCafeObra) cafeNomes.push(nome);
    if (horaDecimal < CORTE_ALMOCO_HORAS && pref.almocaObra)   almocoNomes.push(nome);
  });

  cafeNomes.sort((a, b) => a.localeCompare(b, "pt-BR"));
  almocoNomes.sort((a, b) => a.localeCompare(b, "pt-BR"));

  return {
    data: hojeISO,
    cafeNomes,
    almocoNomes,
    custoCafe: cafeNomes.length * PRECO_CAFE,
    custoAlmoco: almocoNomes.length * PRECO_ALMOCO,
    custoGeral: cafeNomes.length * PRECO_CAFE + almocoNomes.length * PRECO_ALMOCO
  };
}

function construirSVGRefeicoesHoje(dados, logoBase64) {
  const fmt = v => "R$ " + v.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const fmtDataBR = iso => iso.split("-").reverse().join("/");

  const LARGURA = 800;
  const PAD = 44;
  const ALT_HEADER = 200;
  const ALT_COL_HEADER = 40;
  const ALT_LINHA_NOME = 30;
  const ALT_TOTAIS = 150;
  const ALT_FOOTER = 50;

  const linhas = Math.max(dados.cafeNomes.length, dados.almocoNomes.length, 1);
  const ALTURA = ALT_HEADER + ALT_COL_HEADER + linhas * ALT_LINHA_NOME + ALT_TOTAIS + ALT_FOOTER + PAD;

  const larguraTabela = LARGURA - PAD * 2;
  const colEsquerda = PAD + larguraTabela * 0.02;
  const colDireita  = PAD + larguraTabela * 0.54;
  const larguraCol  = larguraTabela * 0.44;

  let y = ALT_HEADER;

  const cabecalhoColunas = `
    <text x="${colEsquerda}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">CAFÉ DA MANHÃ (${dados.cafeNomes.length})</text>
    <text x="${colDireita}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">ALMOÇO (${dados.almocoNomes.length})</text>
    <line x1="${PAD}" y1="${y + 36}" x2="${PAD + larguraTabela}" y2="${y + 36}" stroke="rgba(165,214,167,0.25)" stroke-width="1"/>
  `;
  y += ALT_COL_HEADER;

  const listaOuVazio = (nomes) => nomes.length > 0
    ? nomes
    : ["—"];

  const cafeLista = listaOuVazio(dados.cafeNomes);
  const almocoLista = listaOuVazio(dados.almocoNomes);

  const colunaTexto = (nomes, x) => nomes.map((nome, i) => `
    <text x="${x}" y="${y + i * ALT_LINHA_NOME + 21}" font-size="15" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${nome}</text>
  `).join("");

  const colunas = `
    <rect x="${PAD}" y="${y - 6}" width="${larguraCol}" height="${linhas * ALT_LINHA_NOME + 6}" fill="rgba(255,255,255,0.03)" rx="10"/>
    <rect x="${colDireita - (colEsquerda - PAD)}" y="${y - 6}" width="${larguraCol}" height="${linhas * ALT_LINHA_NOME + 6}" fill="rgba(255,255,255,0.03)" rx="10"/>
    ${colunaTexto(cafeLista, colEsquerda)}
    ${colunaTexto(almocoLista, colDireita)}
  `;
  y += linhas * ALT_LINHA_NOME;

  const totaisY = y + 20;
  const totaisAltura = ALT_TOTAIS - 20;
  const blocoTotais = `
    <rect x="${PAD}" y="${totaisY}" width="${larguraTabela}" height="${totaisAltura}" rx="16" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${totaisY + 34}" font-size="14" font-weight="700" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">TOTAL DE HOJE</text>

    <text x="${PAD + 28}" y="${totaisY + 66}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">Café da manhã</text>
    <text x="${PAD + 28}" y="${totaisY + 88}" font-size="20" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${dados.cafeNomes.length} <tspan font-size="13" fill="#8fbf99" font-weight="400">(${fmt(dados.custoCafe)})</tspan></text>

    <text x="${PAD + larguraTabela * 0.36}" y="${totaisY + 66}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">Almoço</text>
    <text x="${PAD + larguraTabela * 0.36}" y="${totaisY + 88}" font-size="20" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${dados.almocoNomes.length} <tspan font-size="13" fill="#8fbf99" font-weight="400">(${fmt(dados.custoAlmoco)})</tspan></text>

    <line x1="${PAD + larguraTabela * 0.66}" y1="${totaisY + 20}" x2="${PAD + larguraTabela * 0.66}" y2="${totaisY + totaisAltura - 20}" stroke="rgba(165,214,167,0.3)" stroke-width="1"/>

    <text x="${PAD + larguraTabela - 28}" y="${totaisY + 40}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif" text-anchor="end">TOTAL GERAL</text>
    <text x="${PAD + larguraTabela - 28}" y="${totaisY + 74}" font-size="30" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmt(dados.custoGeral)}</text>
  `;

  const footerY = totaisY + totaisAltura + 34;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Refeições de Hoje • Sistema GW • Gerado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>

  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>

  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="26" font-weight="800" letter-spacing="3" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">GREEN WALL</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="4" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">REFEIÇÕES DE HOJE</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 82}" font-size="14" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${fmtDataBR(dados.data)}</text>

  ${cabecalhoColunas}
  ${colunas}
  ${blocoTotais}
  ${footer}
</svg>`;
}

async function gerarImagemRefeicoesHoje(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGRefeicoesHoje(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// ── Resumo de ponto de hoje (todo mundo) ─────────────────────────────────
// Quem bateu entrada hoje (com horário) e quem ainda não bateu, entre os
// funcionários ativos — mesma base de dados do alerta checarEAvisarPontoEm
// Aberto, só que como imagem (pra mandar pra um grupo) em vez de lista de
// texto pro número fixo. Pedido do João, 2026-10-09.
async function calcularPontoHojeComNomes(hojeISO) {
  const inicio = new Date(hojeISO + "T00:00:00-03:00");
  const fim    = new Date(hojeISO + "T23:59:59-03:00");

  const [snap, funcSnap] = await Promise.all([
    db.collection("pontos")
      .where("tipo", "==", "entrada")
      .where("timestamp", ">=", inicio)
      .where("timestamp", "<=", fim)
      .orderBy("timestamp")
      .get(),
    db.collection("funcionarios").get()
  ]);

  const funcAtivos = funcSnap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(f => f.ativo !== false);

  const entradaPorId = {};
  snap.docs.forEach(d => {
    const p = d.data();
    if (!p.funcionarioId || !p.timestamp) return;
    const ts = p.timestamp.toDate().getTime();
    const atual = entradaPorId[p.funcionarioId];
    if (!atual || ts < atual) entradaPorId[p.funcionarioId] = ts;
  });

  const bateram = [], naoBateram = [];
  funcAtivos.forEach(f => {
    const ts = entradaPorId[f.id];
    if (ts) {
      const hora = new Date(ts).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
      bateram.push({ nome: f.nome, hora });
    } else {
      naoBateram.push(f.nome);
    }
  });

  bateram.sort((a, b) => a.hora.localeCompare(b.hora));
  naoBateram.sort((a, b) => a.localeCompare(b, "pt-BR"));

  return { data: hojeISO, bateram, naoBateram, totalAtivos: funcAtivos.length };
}

function construirSVGPontoHoje(dados, logoBase64) {
  const fmtDataBR = iso => iso.split("-").reverse().join("/");

  const LARGURA = 800;
  const PAD = 44;
  const ALT_HEADER = 200;
  const ALT_COL_HEADER = 40;
  const ALT_LINHA_NOME = 30;
  const ALT_TOTAIS = 110;
  const ALT_FOOTER = 50;

  const linhas = Math.max(dados.bateram.length, dados.naoBateram.length, 1);
  const ALTURA = ALT_HEADER + ALT_COL_HEADER + linhas * ALT_LINHA_NOME + ALT_TOTAIS + ALT_FOOTER + PAD;

  const larguraTabela = LARGURA - PAD * 2;
  const colEsquerda = PAD + larguraTabela * 0.02;
  const colDireita  = PAD + larguraTabela * 0.54;
  const larguraCol  = larguraTabela * 0.44;

  let y = ALT_HEADER;

  const cabecalhoColunas = `
    <text x="${colEsquerda}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">BATERAM PONTO (${dados.bateram.length})</text>
    <text x="${colDireita}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#ff8a80" font-family="Arial, Helvetica, sans-serif">NÃO BATERAM (${dados.naoBateram.length})</text>
    <line x1="${PAD}" y1="${y + 36}" x2="${PAD + larguraTabela}" y2="${y + 36}" stroke="rgba(165,214,167,0.25)" stroke-width="1"/>
  `;
  y += ALT_COL_HEADER;

  const bateramLista = dados.bateram.length > 0 ? dados.bateram : [{ nome: "—", hora: "" }];
  const naoBateramLista = dados.naoBateram.length > 0 ? dados.naoBateram : ["—"];

  const colunaBateram = bateramLista.map((item, i) => `
    <text x="${colEsquerda}" y="${y + i * ALT_LINHA_NOME + 21}" font-size="14" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${escXml(item.nome)}${item.hora ? ` <tspan fill="#8fbf99" font-size="12">${item.hora}</tspan>` : ""}</text>
  `).join("");
  const colunaNaoBateram = naoBateramLista.map((nome, i) => `
    <text x="${colDireita}" y="${y + i * ALT_LINHA_NOME + 21}" font-size="14" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${escXml(nome)}</text>
  `).join("");

  const colunas = `
    <rect x="${PAD}" y="${y - 6}" width="${larguraCol}" height="${linhas * ALT_LINHA_NOME + 6}" fill="rgba(255,255,255,0.03)" rx="10"/>
    <rect x="${colDireita - (colEsquerda - PAD)}" y="${y - 6}" width="${larguraCol}" height="${linhas * ALT_LINHA_NOME + 6}" fill="rgba(255,255,255,0.03)" rx="10"/>
    ${colunaBateram}
    ${colunaNaoBateram}
  `;
  y += linhas * ALT_LINHA_NOME;

  const totaisY = y + 20;
  const totaisAltura = ALT_TOTAIS - 20;
  const blocoTotais = `
    <rect x="${PAD}" y="${totaisY}" width="${larguraTabela}" height="${totaisAltura}" rx="16" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${totaisY + 34}" font-size="14" font-weight="700" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">TOTAL DE HOJE</text>
    <text x="${PAD + larguraTabela - 28}" y="${totaisY + 40}" font-size="30" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${dados.bateram.length}/${dados.totalAtivos}</text>
  `;

  const footerY = totaisY + totaisAltura + 34;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Ponto de Hoje • Sistema GW • Gerado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>

  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>

  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="26" font-weight="800" letter-spacing="3" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">GREEN WALL</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="4" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">PONTO DE HOJE</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 82}" font-size="14" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${fmtDataBR(dados.data)}</text>

  ${cabecalhoColunas}
  ${colunas}
  ${blocoTotais}
  ${footer}
</svg>`;
}

async function gerarImagemPontoHoje(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGPontoHoje(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// ── Extrato de ponto individual ──────────────────────────────────────────

function escXml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtHorasMin(decimalHoras) {
  const totalMin = Math.round(decimalHoras * 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h${m > 0 ? " " + m + "min" : ""}`;
}

// Pareia entrada->saída em ordem (cobre o caso de intervalo de almoço com
// duas entradas/saídas no mesmo dia) e soma só os intervalos já fechados.
// Uma entrada sem saída correspondente marca o dia como "incompleto" —
// nunca chuta quantas horas o funcionário ainda ia trabalhar. Saídas
// geradas pelo fechamento automático do ponto (index.html fecha, às 12h,
// entradas esquecidas sem saída — flag "fechamentoAutomatico") são
// marcadas como tal, pra não parecerem um horário real batido pela pessoa.
//
// Também traz os registros de TODOS os funcionários no período (não só o
// alvo) pra descobrir em que dias outros bateram ponto e o funcionário
// alvo não — esses dias entram no relatório como "falta". Como a
// referência de "dia trabalhado pela empresa" vem só de entradas reais de
// outras pessoas, dias sem ninguém trabalhando (fim de semana, feriado)
// nunca são sinalizados como falta.
async function calcularExtratoPonto(funcionarioId, data_inicio, data_fim) {
  const funcionarioDoc = await db.collection("funcionarios").doc(funcionarioId).get();
  const funcionarioNome = funcionarioDoc.exists ? funcionarioDoc.data().nome : null;

  const inicio = new Date(data_inicio + "T00:00:00-03:00");
  const fim    = new Date(data_fim + "T23:59:59-03:00");

  const snap = await db.collection("pontos")
    .where("timestamp", ">=", inicio)
    .where("timestamp", "<=", fim)
    .orderBy("timestamp")
    .get();

  const porDiaAlvo = {};
  const diasComOutros = new Set();

  snap.docs.forEach(d => {
    const p = d.data();
    if (!p.timestamp || !p.tipo) return;
    const ts = p.timestamp.toDate();
    const diaKey = ts.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

    if (p.funcionarioId === funcionarioId) {
      if (!porDiaAlvo[diaKey]) porDiaAlvo[diaKey] = [];
      porDiaAlvo[diaKey].push({ tipo: p.tipo, ts, auto: !!p.fechamentoAutomatico });
    } else if (p.tipo === "entrada") {
      // Sábado/domingo nunca vira falta, mesmo que outros tenham trabalhado
      // nesse fim de semana — só entram como referência de falta os dias
      // úteis. Se o próprio alvo tiver um registro no fim de semana, ele
      // ainda aparece normal no relatório (via porDiaAlvo, não depende disso).
      const diaSemana = ts.toLocaleDateString("en-US", { timeZone: "America/Sao_Paulo", weekday: "short" });
      if (diaSemana !== "Sat" && diaSemana !== "Sun") diasComOutros.add(diaKey);
    }
  });

  const fmtHora = ts => ts.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
  const todasAsChaves = new Set([...Object.keys(porDiaAlvo), ...diasComOutros]);

  let totalHoras = 0;
  let diasIncompletos = 0;
  let diasFalta = 0;
  let algumSaidaAuto = false;

  const dias = [...todasAsChaves].sort().map(diaKey => {
    const [ano, mes, dia] = diaKey.split("-");
    const dataBR = `${dia}/${mes}/${ano}`;
    const eventos = porDiaAlvo[diaKey];

    if (!eventos) {
      diasFalta++;
      return { data: dataBR, falta: true };
    }

    const primeiraEntrada = eventos.find(e => e.tipo === "entrada");
    const ultimaSaida = [...eventos].reverse().find(e => e.tipo === "saida");

    let abertura = null;
    let horasDia = 0;
    eventos.forEach(e => {
      if (e.tipo === "entrada") {
        abertura = e.ts;
      } else if (e.tipo === "saida" && abertura) {
        horasDia += (e.ts.getTime() - abertura.getTime()) / 3600000;
        abertura = null;
      }
    });
    const incompleto = abertura !== null; // sobrou entrada sem saída

    totalHoras += horasDia;
    if (incompleto) diasIncompletos++;
    const saidaAuto = !incompleto && !!(ultimaSaida && ultimaSaida.auto);
    if (saidaAuto) algumSaidaAuto = true;

    return {
      data: dataBR,
      entrada: primeiraEntrada ? fmtHora(primeiraEntrada.ts) : "—",
      saida: (ultimaSaida && !incompleto) ? fmtHora(ultimaSaida.ts) : "—",
      horas: horasDia,
      incompleto,
      saidaAuto,
      falta: false
    };
  });

  return {
    periodo: { inicio: data_inicio, fim: data_fim },
    funcionarioId,
    funcionarioNome,
    dias,
    algumSaidaAuto,
    totais: {
      diasTrabalhados: dias.filter(d => !d.falta).length,
      totalHoras,
      diasIncompletos,
      diasFalta
    }
  };
}

function construirSVGExtratoPonto(dados, logoBase64) {
  const fmtDataBR = iso => iso.split("-").reverse().join("/");

  const LARGURA = 800;
  const PAD = 44;
  const ALT_HEADER = 200;
  const ALT_LINHA = 48;
  const ALT_TABELA_HEADER = 40;
  const ALT_TOTAIS = 150;
  const ALT_FOOTER = 50;
  const ALT_LEGENDA = dados.algumSaidaAuto ? 22 : 0;

  const ALTURA = ALT_HEADER + ALT_TABELA_HEADER + dados.dias.length * ALT_LINHA + ALT_TOTAIS + ALT_LEGENDA + ALT_FOOTER + PAD;

  const larguraTabela = LARGURA - PAD * 2;
  const colData = PAD + 24;
  const colEntrada = PAD + larguraTabela * 0.42;
  const colSaida = PAD + larguraTabela * 0.62;
  const colHoras = PAD + larguraTabela - 24;

  let y = ALT_HEADER;

  const headerTabela = `
    <text x="${colData}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">DATA</text>
    <text x="${colEntrada}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">ENTRADA</text>
    <text x="${colSaida}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">SAÍDA</text>
    <text x="${colHoras}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="end">HORAS</text>
    <line x1="${PAD}" y1="${y + 36}" x2="${PAD + larguraTabela}" y2="${y + 36}" stroke="rgba(165,214,167,0.25)" stroke-width="1"/>
  `;
  y += ALT_TABELA_HEADER;

  const linhas = dados.dias.map((d, i) => {
    const bg = i % 2 === 0 ? "rgba(255,255,255,0.035)" : "transparent";
    const rowY = y;
    let linha;
    if (d.falta) {
      linha = `
        <rect x="${PAD}" y="${rowY}" width="${larguraTabela}" height="${ALT_LINHA}" fill="${bg}" rx="10"/>
        <text x="${colData}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${d.data}</text>
        <text x="${colHoras}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="15" font-weight="700" letter-spacing="1.5" fill="#ff8a80" font-family="Arial, Helvetica, sans-serif" text-anchor="end">FALTA</text>
      `;
    } else {
      const corHoras = d.incompleto ? "#ffb74d" : "#69f0ae";
      const textoHoras = d.incompleto ? "em aberto" : fmtHorasMin(d.horas);
      const textoSaida = d.saidaAuto ? `${d.saida}*` : d.saida;
      const corSaida = d.saidaAuto ? "#ffb74d" : "#c8e6c9";
      linha = `
        <rect x="${PAD}" y="${rowY}" width="${larguraTabela}" height="${ALT_LINHA}" fill="${bg}" rx="10"/>
        <text x="${colData}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${d.data}</text>
        <text x="${colEntrada}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${d.entrada}</text>
        <text x="${colSaida}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" fill="${corSaida}" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${textoSaida}</text>
        <text x="${colHoras}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="16" font-weight="600" fill="${corHoras}" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${textoHoras}</text>
      `;
    }
    y += ALT_LINHA;
    return linha;
  }).join("");

  const totaisY = y + 20;
  const totaisAltura = ALT_TOTAIS - 20;
  const extrasDias = [];
  if (dados.totais.diasIncompletos) extrasDias.push(`${dados.totais.diasIncompletos} em aberto`);
  if (dados.totais.diasFalta) extrasDias.push(`${dados.totais.diasFalta} falta${dados.totais.diasFalta > 1 ? "s" : ""}`);
  const extrasDiasTxt = extrasDias.length ? ` <tspan font-size="13" fill="#ffb74d" font-weight="400">(${extrasDias.join(", ")})</tspan>` : "";
  const blocoTotais = `
    <rect x="${PAD}" y="${totaisY}" width="${larguraTabela}" height="${totaisAltura}" rx="16" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${totaisY + 34}" font-size="14" font-weight="700" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">TOTAL DO PERÍODO</text>

    <text x="${PAD + 28}" y="${totaisY + 66}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">Dias trabalhados</text>
    <text x="${PAD + 28}" y="${totaisY + 88}" font-size="20" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${dados.totais.diasTrabalhados}${extrasDiasTxt}</text>

    <line x1="${PAD + larguraTabela * 0.5}" y1="${totaisY + 20}" x2="${PAD + larguraTabela * 0.5}" y2="${totaisY + totaisAltura - 20}" stroke="rgba(165,214,167,0.3)" stroke-width="1"/>

    <text x="${PAD + larguraTabela - 28}" y="${totaisY + 40}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif" text-anchor="end">TOTAL DE HORAS</text>
    <text x="${PAD + larguraTabela - 28}" y="${totaisY + 74}" font-size="30" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtHorasMin(dados.totais.totalHoras)}</text>
  `;

  const legendaY = totaisY + totaisAltura + 26;
  const legenda = dados.algumSaidaAuto ? `
    <text x="${PAD}" y="${legendaY}" font-size="11" fill="#ffb74d" font-family="Arial, Helvetica, sans-serif">* saída fechada automaticamente às 12h — sem registro manual nesse dia</text>
  ` : "";

  const footerY = legendaY + ALT_LEGENDA + 8;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Extrato de Ponto • Sistema GW • Gerado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>

  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>

  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="26" font-weight="800" letter-spacing="3" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">GREEN WALL</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="4" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">EXTRATO DE PONTO — ${escXml((dados.funcionarioNome || "").toUpperCase())}</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 82}" font-size="14" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${fmtDataBR(dados.periodo.inicio)} a ${fmtDataBR(dados.periodo.fim)}</text>

  ${headerTabela}
  ${linhas}
  ${blocoTotais}
  ${legenda}
  ${footer}
</svg>`;
}

async function gerarImagemExtratoPonto(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGExtratoPonto(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// Busca, na folha de pagamento mais recente (ou numa específica, via
// folhaId), o grupo de itens de UM funcionário — usado pra gerar o extrato
// individual em imagem. Casamento de nome é parcial e tolerante a
// acento/maiúscula (normTexto); se mais de um funcionário bater com o nome
// informado (ex: "Paulo" -> "Paulo Ricardo" e "Gustavo Paulo"), retorna
// "nome_ambiguo" em vez de escolher um dos dois sozinho.
async function buscarExtratoFolhaFuncionario(nomeFuncionario, folhaId) {
  let folha;
  if (folhaId) {
    const doc = await db.collection("folhas").doc(folhaId).get();
    if (!doc.exists) return { erro: "folha_nao_encontrada" };
    folha = doc.data();
  } else {
    const snap = await db.collection("folhas").orderBy("criadoEm", "desc").limit(1).get();
    if (snap.empty) return { erro: "sem_folha" };
    folha = snap.docs[0].data();
  }

  const alvo = normTexto(nomeFuncionario);
  const candidatos = (folha.grupos || []).filter(g => normTexto(g.funcionario?.nome).includes(alvo));
  if (candidatos.length === 0) return { erro: "funcionario_nao_encontrado" };
  if (candidatos.length > 1) return { erro: "nome_ambiguo", nomesEncontrados: candidatos.map(g => g.funcionario.nome) };

  const grupo = candidatos[0];
  return {
    funcionarioNome: grupo.funcionario.nome,
    cargo: grupo.funcionario.cargo,
    itens: grupo.itens || [],
    subtotal: grupo.subtotal || 0,
    folhaData: folha.data
  };
}

function construirSVGExtratoFolha(dados, logoBase64) {
  const LARGURA = 800;
  const PAD = 44;
  const ALT_HEADER = 190;
  const ALT_LINHA = 44;
  const ALT_TABELA_HEADER = 40;
  const ALT_TOTAIS = 100;
  const ALT_FOOTER = 50;

  // Pintor/Encarregado: itens têm dataRegistro (local + serviço + data).
  // Ajudante por diária: sem dataRegistro, localId já é a própria data.
  const usaLocal = dados.itens.some(it => it.dataRegistro);

  const ALTURA = ALT_HEADER + ALT_TABELA_HEADER + dados.itens.length * ALT_LINHA + ALT_TOTAIS + ALT_FOOTER + PAD;
  const larguraTabela = LARGURA - PAD * 2;
  const col1 = PAD + 24;
  const col2 = PAD + larguraTabela * 0.40;
  const col3 = PAD + larguraTabela * 0.80;
  const colValor = PAD + larguraTabela - 24;

  let y = ALT_HEADER;

  const headerTabela = usaLocal ? `
    <text x="${col1}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">LOCAL</text>
    <text x="${col2}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">SERVIÇO</text>
    <text x="${col3}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">DATA</text>
    <text x="${colValor}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="end">VALOR</text>
    <line x1="${PAD}" y1="${y + 36}" x2="${PAD + larguraTabela}" y2="${y + 36}" stroke="rgba(165,214,167,0.25)" stroke-width="1"/>
  ` : `
    <text x="${col1}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">DATA</text>
    <text x="${col2}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">TIPO</text>
    <text x="${colValor}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="end">VALOR</text>
    <line x1="${PAD}" y1="${y + 36}" x2="${PAD + larguraTabela}" y2="${y + 36}" stroke="rgba(165,214,167,0.25)" stroke-width="1"/>
  `;
  y += ALT_TABELA_HEADER;

  const linhas = dados.itens.map((it, i) => {
    const bg = i % 2 === 0 ? "rgba(255,255,255,0.035)" : "transparent";
    const rowY = y;
    const linha = usaLocal ? `
        <rect x="${PAD}" y="${rowY}" width="${larguraTabela}" height="${ALT_LINHA}" fill="${bg}" rx="10"/>
        <text x="${col1}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="15" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${escXml(it.localId)}</text>
        <text x="${col2}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">${escXml(it.servico)}</text>
        <text x="${col3}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="14" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${escXml(it.dataRegistro || "")}</text>
        <text x="${colValor}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="15" font-weight="600" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(it.valor)}</text>
      ` : `
        <rect x="${PAD}" y="${rowY}" width="${larguraTabela}" height="${ALT_LINHA}" fill="${bg}" rx="10"/>
        <text x="${col1}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="15" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${escXml(it.localId)}</text>
        <text x="${col2}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="14" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">${escXml(it.servico)}</text>
        <text x="${colValor}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="15" font-weight="600" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(it.valor)}</text>
      `;
    y += ALT_LINHA;
    return linha;
  }).join("");

  const totaisY = y + 16;
  const totaisAltura = ALT_TOTAIS - 16;
  const blocoTotais = `
    <rect x="${PAD}" y="${totaisY}" width="${larguraTabela}" height="${totaisAltura}" rx="16" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${totaisY + totaisAltura / 2 - 6}" font-size="14" font-weight="700" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">TOTAL DA FOLHA</text>
    <text x="${PAD + larguraTabela - 28}" y="${totaisY + totaisAltura / 2 + 10}" font-size="26" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(dados.subtotal)}</text>
  `;

  const footerY = totaisY + totaisAltura + 30;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Extrato de Folha • Sistema GW • Gerado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>
  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>
  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="26" font-weight="800" letter-spacing="3" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">GREEN WALL</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="4" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">EXTRATO DE FOLHA — ${escXml((dados.funcionarioNome || "").toUpperCase())}</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 82}" font-size="14" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${escXml(dados.cargo || "")}${dados.folhaData ? " • Folha de " + escXml(dados.folhaData) : ""}</text>

  ${headerTabela}
  ${linhas}
  ${blocoTotais}
  ${footer}
</svg>`;
}

async function gerarImagemExtratoFolha(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGExtratoFolha(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// Recibo de pagamento (Proventos/Descontos/Líquido) — mesma estrutura de
// dados que folha/app.js usa pro recibo individual em tela (montarReciboPessoa:
// proventos/descontos como [{label, valor}], liquido = número), só que
// renderizado em SVG no servidor em vez de html2canvas no navegador, pra
// poder ser gerado em lote (todos os funcionários de uma folha) e mandado
// pro Telegram sem precisar abrir a tela do Recibo pra cada um.
function construirSVGRecibo(dados, logoBase64) {
  const LARGURA = 700;
  const PAD = 44;
  const ALT_HEADER = 190;
  const ALT_TITULO_SECAO = 36;
  const ALT_LINHA = 40;
  // item com "meta" (data/origem em cinza embaixo do rótulo) — usado na
  // composição do bruto e dos descontos (pedido do João, 2026-09-19)
  const ALT_LINHA_META = 56;
  const altItem = it => (it.meta ? ALT_LINHA_META : ALT_LINHA);
  const somaAlt = itens => itens.reduce((a, it) => a + altItem(it), 0);
  const ALT_SUBTOTAL = 34;
  const ESPACO_ENTRE_SECOES = 16;
  const ALT_LIQUIDO = 90;
  const ALT_FOOTER = 50;

  const larguraCard = LARGURA - PAD * 2;
  const totalProv = dados.proventos.reduce((a, p) => a + p.valor, 0);
  const totalDesc = dados.descontos.reduce((a, p) => a + p.valor, 0);

  const altSecaoProv = ALT_TITULO_SECAO + somaAlt(dados.proventos) + ALT_SUBTOTAL;
  const altSecaoDesc = dados.descontos.length ? (ALT_TITULO_SECAO + somaAlt(dados.descontos) + ALT_SUBTOTAL + ESPACO_ENTRE_SECOES) : 0;
  const ALTURA = ALT_HEADER + altSecaoProv + altSecaoDesc + ESPACO_ENTRE_SECOES + ALT_LIQUIDO + ALT_FOOTER + PAD;

  let y = ALT_HEADER;

  function montarSecao(titulo, itens, total, cor, neg) {
    let svg = `<text x="${PAD}" y="${y + 22}" font-size="14" font-weight="700" letter-spacing="1" fill="${cor}" font-family="Arial, Helvetica, sans-serif">${escXml(titulo)}</text>`;
    y += ALT_TITULO_SECAO;
    itens.forEach((it, i) => {
      const bg = i % 2 === 0 ? "rgba(255,255,255,0.035)" : "transparent";
      const alt = altItem(it);
      // com meta: rótulo na metade de cima, data/origem em cinza embaixo;
      // sem meta: rótulo centralizado como sempre
      const yLabel = it.meta ? y + 24 : y + alt / 2 + 5;
      svg += `
        <rect x="${PAD}" y="${y}" width="${larguraCard}" height="${alt}" fill="${bg}" rx="8"/>
        <text x="${PAD + 16}" y="${yLabel}" font-size="15" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${escXml(it.label)}</text>
        ${it.meta ? `<text x="${PAD + 16}" y="${y + 43}" font-size="12" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">${escXml(it.meta)}</text>` : ""}
        <text x="${PAD + larguraCard - 16}" y="${y + alt / 2 + 5}" font-size="15" font-weight="600" fill="${neg ? '#ff8a65' : '#c8e6c9'}" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${neg ? '− ' : ''}${fmtMoeda(it.valor)}</text>
      `;
      y += alt;
    });
    svg += `
      <line x1="${PAD}" y1="${y + 6}" x2="${PAD + larguraCard}" y2="${y + 6}" stroke="rgba(165,214,167,0.2)" stroke-width="1"/>
      <text x="${PAD}" y="${y + ALT_SUBTOTAL / 2 + 12}" font-size="13" font-weight="700" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">Total ${escXml(titulo)}</text>
      <text x="${PAD + larguraCard}" y="${y + ALT_SUBTOTAL / 2 + 12}" font-size="15" font-weight="700" fill="${cor}" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${neg ? '− ' : ''}${fmtMoeda(total)}</text>
    `;
    y += ALT_SUBTOTAL;
    return svg;
  }

  const secaoProventos = montarSecao("Proventos", dados.proventos, totalProv, "#69f0ae", false);
  y += ESPACO_ENTRE_SECOES;
  const secaoDescontos = dados.descontos.length ? montarSecao("Descontos", dados.descontos, totalDesc, "#ff8a65", true) : "";
  if (dados.descontos.length) y += ESPACO_ENTRE_SECOES;

  const blocoLiquido = `
    <rect x="${PAD}" y="${y}" width="${larguraCard}" height="${ALT_LIQUIDO}" rx="16" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${y + ALT_LIQUIDO / 2 - 6}" font-size="14" font-weight="700" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">LÍQUIDO A RECEBER</text>
    <text x="${PAD + larguraCard - 28}" y="${y + ALT_LIQUIDO / 2 + 14}" font-size="28" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(dados.liquido)}</text>
  `;
  y += ALT_LIQUIDO;

  const footerY = y + 34;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Recibo de Pagamento • Sistema GW • ${escXml(dados.data || "")}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>
  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>
  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="24" font-weight="800" letter-spacing="2" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${escXml((dados.nome || "").toUpperCase())}</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="3" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">${escXml((dados.cargo || "").toUpperCase())}${dados.cargo ? " • " : ""}RECIBO DE PAGAMENTO</text>

  ${secaoProventos}
  ${secaoDescontos}
  ${blocoLiquido}
  ${footer}
</svg>`;
}

async function gerarImagemRecibo(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGRecibo(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// Relatório itemizado (Local · Serviço · Valor, por profissional) mandado
// pro Telegram ao fechar a folha — pedido do João (2026-09-18): saber quais
// serviços do mapa estão sendo pagos e por quem, separado do recibo
// financeiro (que só mostra Produção/Diária/Descontos agregados). dados =
// { data, grupos: [{nome, cargo, itens: [{local, servico, valor}], subtotal}], totalGeral }.
function construirSVGFolhaProducao(dados) {
  const LARGURA = 700;
  const PAD = 32;
  const ALT_TITULO = 96;
  const ALT_CABEC_PESSOA = 40;
  const ALT_LINHA_ITEM = 30;
  const ALT_SUBTOTAL = 32;
  const ESPACO_ENTRE_PESSOAS = 10;
  const ALT_TOTAL_GERAL = 64;
  const ALT_FOOTER = 34;

  const larguraCard = LARGURA - PAD * 2;
  const grupos = dados.grupos || [];

  let altPessoas = 0;
  grupos.forEach(g => {
    altPessoas += ALT_CABEC_PESSOA + (g.itens || []).length * ALT_LINHA_ITEM + ALT_SUBTOTAL + ESPACO_ENTRE_PESSOAS;
  });

  const ALTURA = ALT_TITULO + altPessoas + ALT_TOTAL_GERAL + ALT_FOOTER + PAD;

  let y = ALT_TITULO;
  let corpo = "";
  grupos.forEach(g => {
    corpo += `
      <rect x="${PAD}" y="${y}" width="${larguraCard}" height="${ALT_CABEC_PESSOA}" fill="rgba(105,240,174,0.10)" rx="8"/>
      <text x="${PAD + 14}" y="${y + ALT_CABEC_PESSOA / 2 + 5}" font-size="16" font-weight="800" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif">${escXml(g.nome || "")}</text>
      <text x="${PAD + larguraCard - 14}" y="${y + ALT_CABEC_PESSOA / 2 + 5}" font-size="12" font-weight="700" letter-spacing="1" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${escXml((g.cargo || "").toUpperCase())}</text>
    `;
    y += ALT_CABEC_PESSOA;
    (g.itens || []).forEach((it, i) => {
      const bg = i % 2 === 0 ? "rgba(255,255,255,0.03)" : "transparent";
      corpo += `
        <rect x="${PAD}" y="${y}" width="${larguraCard}" height="${ALT_LINHA_ITEM}" fill="${bg}"/>
        <text x="${PAD + 12}" y="${y + ALT_LINHA_ITEM / 2 + 4}" font-size="12" font-weight="700" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">${escXml(it.local || "")}</text>
        <text x="${PAD + 92}" y="${y + ALT_LINHA_ITEM / 2 + 4}" font-size="13" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${escXml(it.servico || "")}</text>
        <text x="${PAD + larguraCard - 12}" y="${y + ALT_LINHA_ITEM / 2 + 4}" font-size="13" font-weight="600" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(it.valor)}</text>
      `;
      y += ALT_LINHA_ITEM;
    });
    corpo += `
      <line x1="${PAD}" y1="${y + 4}" x2="${PAD + larguraCard}" y2="${y + 4}" stroke="rgba(165,214,167,0.2)" stroke-width="1"/>
      <text x="${PAD + larguraCard}" y="${y + ALT_SUBTOTAL / 2 + 10}" font-size="13" font-weight="700" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">Subtotal: ${fmtMoeda(g.subtotal || 0)}</text>
    `;
    y += ALT_SUBTOTAL + ESPACO_ENTRE_PESSOAS;
  });

  const blocoTotal = `
    <rect x="${PAD}" y="${y}" width="${larguraCard}" height="${ALT_TOTAL_GERAL}" rx="14" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 22}" y="${y + ALT_TOTAL_GERAL / 2 + 6}" font-size="14" font-weight="800" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">TOTAL GERAL</text>
    <text x="${PAD + larguraCard - 22}" y="${y + ALT_TOTAL_GERAL / 2 + 9}" font-size="22" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(dados.totalGeral || 0)}</text>
  `;
  y += ALT_TOTAL_GERAL;

  const footer = `
    <text x="${LARGURA / 2}" y="${y + 26}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Sistema GW • ${escXml(dados.data || "")}</text>
  `;

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>
  <text x="${LARGURA / 2}" y="40" font-size="22" font-weight="800" letter-spacing="1.5" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">FOLHA DE PAGAMENTO DA PRODUÇÃO</text>
  <text x="${LARGURA / 2}" y="64" font-size="12" letter-spacing="1" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Emitida em ${escXml(dados.data || "")}</text>
  ${corpo}
  ${blocoTotal}
  ${footer}
</svg>`;
}

async function gerarImagemFolhaProducao(dados) {
  const svg = construirSVGFolhaProducao(dados);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// Extrai o nome do funcionário de uma descrição "Adiantamento: {nome} — ..."
// OU "Adiantamento {nome}" sem ":" (digitado à mão em lançamentos manuais de
// Contas a Pagar — mesmo padrão usado em funcionarios/app.js e caixa/relatorio.html).
function extrairNomeAdiantamento(descricao) {
  const desc = descricao || "";
  const m = desc.match(/^Adiantamento:?\s+(.+)/);
  if (!m) return null;
  return m[1].split(/\s*[—–\-]/)[0].trim();
}

async function buscarExtratoAdiantamentosFuncionario(nomeFuncionario, apenasPagos) {
  const funcSnap = await db.collection("funcionarios").get();
  const alvo = normTexto(nomeFuncionario);
  const candidatos = funcSnap.docs.filter(d => normTexto(d.data().nome).includes(alvo));
  if (candidatos.length === 0) return { erro: "funcionario_nao_encontrado" };
  if (candidatos.length > 1) return { erro: "nome_ambiguo", nomesEncontrados: candidatos.map(d => d.data().nome) };

  const nomeReal = candidatos[0].data().nome;
  const alvoNome = normTexto(nomeReal);
  const itens = [];

  // Adiantamento já migrado pro A Receber: o status vem do documento lá
  // (baixado pela folha ou pelo caixa; em aberto pode estar "a vencer").
  const recSnap = await db.collection("contasReceber").where("tipo", "==", "adiantamento").get();
  const recPorId = new Map(recSnap.docs.map(d => [d.id, d.data()]));
  const hojeZero = parseDataVencimento(hojeBRServidor()); // meia-noite de hoje (Brasília), em ms
  const statusDoReceber = id => {
    const rec = recPorId.get(id);
    if (!rec) return null;
    if (rec.status === "baixado") return { status: rec.baixadoPor === "folha" ? "Descontado da folha" : "Quitado no caixa", descontado: true };
    const venc = parseDataVencimento(rec.vencimento || rec.data);
    if (venc && venc > hojeZero) return { status: `Em aberto (vence ${rec.vencimento})`, descontado: false, aVencer: true };
    return { status: "Em aberto", descontado: false };
  };

  const lancSnap = await db.collection("lancamentos")
    .where("origem", "in", ["ANE->ADIANTAMENTO", "JOAO->ADIANTAMENTO", "ANE->ANTECIPACAO", "JOAO->ANTECIPACAO"])
    .get();
  lancSnap.docs.forEach(d => {
    const r = d.data();
    const nome = extrairNomeAdiantamento(r.descricao);
    if (!nome || normTexto(nome) !== alvoNome) return;
    const descontado = (r.origem || "").endsWith("ANTECIPACAO");
    const viaRec = r.contaReceberId ? statusDoReceber(r.contaReceberId) : null;
    itens.push({
      data: r.data || "",
      valor: r.saida || 0,
      origem: "Caixa",
      status: viaRec ? viaRec.status : (descontado ? "Descontado da folha" : "Em aberto"),
      descontado: viaRec ? viaRec.descontado : descontado,
      aVencer: !!(viaRec && viaRec.aVencer)
    });
  });

  const cpSnap = await db.collection("contasPagar").get();
  cpSnap.docs.forEach(d => {
    const r = d.data();
    const nome = extrairNomeAdiantamento(r.descricao);
    if (!nome || normTexto(nome) !== alvoNome) return;
    const baixado = r.status === "baixado";
    const valor = baixado ? (r.valorOriginal !== undefined ? r.valorOriginal : r.valor || 0) : (r.valor || 0);
    const viaRec = r.contaReceberId ? statusDoReceber(r.contaReceberId) : null;
    const descontado = viaRec ? viaRec.descontado : (baixado && !!r.descontadoDaFolha);
    const status = viaRec ? viaRec.status : (!baixado ? "Aguardando pagamento" : (descontado ? "Descontado da folha" : "Em aberto"));
    itens.push({
      data: (baixado ? r.dataBaixa : r.data) || r.data || "",
      valor,
      origem: "Contas a Pagar",
      status,
      descontado,
      aVencer: !!(viaRec && viaRec.aVencer)
    });
  });

  itens.sort((a, b) => (parseDataVencimento(a.data) || 0) - (parseDataVencimento(b.data) || 0));

  const itensFiltrados = apenasPagos
    ? itens.filter(it => it.descontado)
    : itens.filter(it => !it.descontado);

  const total = apenasPagos
    ? itensFiltrados.reduce((s, it) => s + it.valor, 0)
    : itensFiltrados.filter(it => it.status === "Em aberto").reduce((s, it) => s + it.valor, 0);

  return { funcionarioNome: nomeReal, itens: itensFiltrados, total, apenasPagos: !!apenasPagos };
}

// Converte o campo livre "telefone" de um funcionário (ex: "(81) 99211-4764")
// pro formato que a Evolution API espera: só dígitos, com DDI 55 na frente.
function formatarNumeroWhatsApp(telefone) {
  let digitos = String(telefone || "").replace(/\D/g, "");
  if (!digitos) return null;
  if (!digitos.startsWith("55")) digitos = "55" + digitos;
  return digitos;
}

// Busca o telefone de quem vai RECEBER uma mensagem: primeiro em Funcionários,
// e só se o nome não bater com ninguém lá, cai pro cadastro de Contatos
// (pessoas que não são funcionário — ex: outro sócio, terceiro). Ambíguo em
// Funcionários já retorna o erro ali, sem tentar Contatos também.
async function buscarTelefoneDestinatario(nome) {
  const funcSnap = await db.collection("funcionarios").get();
  const alvo = normTexto(nome);
  const candidatosFunc = funcSnap.docs.filter(d => normTexto(d.data().nome).includes(alvo));

  if (candidatosFunc.length === 1) {
    const f = candidatosFunc[0].data();
    const numero = formatarNumeroWhatsApp(f.telefone);
    if (!numero) return { erro: "sem_telefone", nome: f.nome };
    return { nome: f.nome, telefone: numero, origem: "funcionarios" };
  }
  if (candidatosFunc.length > 1) {
    return { erro: "nome_ambiguo", nomesEncontrados: candidatosFunc.map(d => d.data().nome) };
  }

  const contSnap = await db.collection("contatos").get();
  const candidatosCont = contSnap.docs.filter(d => normTexto(d.data().nome).includes(alvo));

  if (candidatosCont.length === 1) {
    const c = candidatosCont[0].data();
    const numero = formatarNumeroWhatsApp(c.telefone);
    if (!numero) return { erro: "sem_telefone", nome: c.nome };
    return { nome: c.nome, telefone: numero, origem: "contatos" };
  }
  if (candidatosCont.length > 1) {
    return { erro: "nome_ambiguo", nomesEncontrados: candidatosCont.map(d => d.data().nome) };
  }

  return { erro: "destinatario_nao_encontrado" };
}

function construirSVGExtratoAdiantamentos(dados, logoBase64) {
  const LARGURA = 800;
  const PAD = 44;
  const ALT_HEADER = 190;
  const ALT_LINHA = 44;
  const ALT_TABELA_HEADER = 40;
  const ALT_TOTAIS = 100;
  const ALT_FOOTER = 50;

  const ALTURA = ALT_HEADER + ALT_TABELA_HEADER + dados.itens.length * ALT_LINHA + ALT_TOTAIS + ALT_FOOTER + PAD;
  const larguraTabela = LARGURA - PAD * 2;
  const col1 = PAD + 24;
  const col2 = PAD + larguraTabela * 0.30;
  const col3 = PAD + larguraTabela * 0.58;
  const colValor = PAD + larguraTabela - 24;

  let y = ALT_HEADER;

  const headerTabela = `
    <text x="${col1}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">DATA</text>
    <text x="${col2}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">ORIGEM</text>
    <text x="${col3}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif">STATUS</text>
    <text x="${colValor}" y="${y + 26}" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7fb88a" font-family="Arial, Helvetica, sans-serif" text-anchor="end">VALOR</text>
    <line x1="${PAD}" y1="${y + 36}" x2="${PAD + larguraTabela}" y2="${y + 36}" stroke="rgba(165,214,167,0.25)" stroke-width="1"/>
  `;
  y += ALT_TABELA_HEADER;

  const corStatus = s => s === "Em aberto" ? "#ffab40" : (s === "Aguardando pagamento" ? "#90a4ae" : "#69f0ae");

  const linhas = dados.itens.map((it, i) => {
    const bg = i % 2 === 0 ? "rgba(255,255,255,0.035)" : "transparent";
    const rowY = y;
    const linha = `
        <rect x="${PAD}" y="${rowY}" width="${larguraTabela}" height="${ALT_LINHA}" fill="${bg}" rx="10"/>
        <text x="${col1}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="14" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif">${escXml(it.data)}</text>
        <text x="${col2}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="13" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">${escXml(it.origem)}</text>
        <text x="${col3}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="13" font-weight="600" fill="${corStatus(it.status)}" font-family="Arial, Helvetica, sans-serif">${escXml(it.status)}</text>
        <text x="${colValor}" y="${rowY + ALT_LINHA / 2 + 6}" font-size="15" font-weight="600" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(it.valor)}</text>
      `;
    y += ALT_LINHA;
    return linha;
  }).join("");

  const corTotal = dados.apenasPagos ? "#69f0ae" : "#ffab40";
  const rotuloTotal = dados.apenasPagos ? "TOTAL PAGO" : "TOTAL EM ABERTO";
  const totaisY = y + 16;
  const totaisAltura = ALT_TOTAIS - 16;
  const blocoTotais = `
    <rect x="${PAD}" y="${totaisY}" width="${larguraTabela}" height="${totaisAltura}" rx="16" fill="${dados.apenasPagos ? "rgba(105,240,174,0.08)" : "rgba(255,171,64,0.08)"}" stroke="${dados.apenasPagos ? "rgba(105,240,174,0.35)" : "rgba(255,171,64,0.35)"}" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${totaisY + totaisAltura / 2 - 6}" font-size="14" font-weight="700" letter-spacing="1" fill="${dados.apenasPagos ? "#a5d6a7" : "#ffcc80"}" font-family="Arial, Helvetica, sans-serif">${rotuloTotal}</text>
    <text x="${PAD + larguraTabela - 28}" y="${totaisY + totaisAltura / 2 + 10}" font-size="26" font-weight="800" fill="${corTotal}" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(dados.total)}</text>
  `;

  const footerY = totaisY + totaisAltura + 30;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Extrato de Adiantamentos • Sistema GW • Gerado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>
  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>
  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="26" font-weight="800" letter-spacing="3" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">GREEN WALL</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="4" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">ADIANTAMENTOS ${dados.apenasPagos ? "PAGOS" : "EM ABERTO"} — ${escXml((dados.funcionarioNome || "").toUpperCase())}</text>

  ${headerTabela}
  ${linhas}
  ${blocoTotais}
  ${footer}
</svg>`;
}

async function gerarImagemExtratoAdiantamentos(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGExtratoAdiantamentos(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// Mesmo padrão visual do extrato de adiantamentos (fundo verde escuro,
// logo GW no topo), só que com Bruto/Juros em duas linhas simples e o
// Líquido destacado num bloco no final — igual ao card de total do extrato.
function construirSVGOperacaoBBS(dados, logoBase64) {
  const LARGURA = 700;
  const PAD = 44;
  const ALT_HEADER = 190;
  const ALT_LINHA = 54;
  const ESPACO_ANTES_LIQUIDO = 24;
  const ALT_LIQUIDO = 100;
  const ALT_FOOTER = 50;

  const ALTURA = ALT_HEADER + ALT_LINHA * 2 + ESPACO_ANTES_LIQUIDO + ALT_LIQUIDO + ALT_FOOTER + PAD;
  const larguraCard = LARGURA - PAD * 2;

  let y = ALT_HEADER;

  const linhaBruto = `
    <text x="${PAD + 24}" y="${y + ALT_LINHA / 2 + 6}" font-size="16" font-weight="600" letter-spacing="0.5" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">Bruto</text>
    <text x="${PAD + larguraCard - 24}" y="${y + ALT_LINHA / 2 + 6}" font-size="20" font-weight="700" fill="#e8f5e9" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(dados.bruto)}</text>
  `;
  y += ALT_LINHA;

  const linhaJuros = `
    <line x1="${PAD}" y1="${y}" x2="${PAD + larguraCard}" y2="${y}" stroke="rgba(165,214,167,0.18)" stroke-width="1"/>
    <text x="${PAD + 24}" y="${y + ALT_LINHA / 2 + 6}" font-size="16" font-weight="600" letter-spacing="0.5" fill="#c8e6c9" font-family="Arial, Helvetica, sans-serif">Juros</text>
    <text x="${PAD + larguraCard - 24}" y="${y + ALT_LINHA / 2 + 6}" font-size="20" font-weight="700" fill="#ffab40" font-family="Arial, Helvetica, sans-serif" text-anchor="end">− ${fmtMoeda(dados.juros)}</text>
  `;
  y += ALT_LINHA + ESPACO_ANTES_LIQUIDO;

  const blocoLiquido = `
    <rect x="${PAD}" y="${y}" width="${larguraCard}" height="${ALT_LIQUIDO}" rx="16" fill="rgba(105,240,174,0.08)" stroke="rgba(105,240,174,0.35)" stroke-width="1.5"/>
    <text x="${PAD + 28}" y="${y + ALT_LIQUIDO / 2 - 6}" font-size="14" font-weight="700" letter-spacing="1" fill="#a5d6a7" font-family="Arial, Helvetica, sans-serif">LÍQUIDO</text>
    <text x="${PAD + larguraCard - 28}" y="${y + ALT_LIQUIDO / 2 + 12}" font-size="30" font-weight="800" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="end">${fmtMoeda(dados.liquido)}</text>
  `;
  y += ALT_LIQUIDO;

  const footerY = y + 34;
  const footer = `
    <text x="${LARGURA / 2}" y="${footerY}" font-size="11" letter-spacing="1" fill="#5a8a63" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">Sistema GW • Gerado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}</text>
  `;

  const logoW = 64, logoH = 64 * (1106 / 1422);

  return `
<svg width="${LARGURA}" height="${ALTURA}" viewBox="0 0 ${LARGURA} ${ALTURA}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#12331f"/>
      <stop offset="45%" stop-color="#0c2417"/>
      <stop offset="100%" stop-color="#06120b"/>
    </linearGradient>
    <clipPath id="logoClip"><rect x="0" y="0" width="${logoW}" height="${logoH}" rx="10"/></clipPath>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#69f0ae" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#69f0ae" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="0" y="0" width="${LARGURA}" height="${ALTURA}" fill="url(#bg)"/>
  <circle cx="${LARGURA / 2}" cy="${40 + logoH / 2}" r="90" fill="url(#glow)"/>
  <g transform="translate(${LARGURA / 2 - logoW / 2}, 40)">
    <image href="data:image/png;base64,${logoBase64}" width="${logoW}" height="${logoH}" clip-path="url(#logoClip)"/>
  </g>

  <text x="${LARGURA / 2}" y="${40 + logoH + 34}" font-size="26" font-weight="800" letter-spacing="3" fill="#f1f8f2" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">GREEN WALL</text>
  <text x="${LARGURA / 2}" y="${40 + logoH + 58}" font-size="13" font-weight="700" letter-spacing="4" fill="#69f0ae" font-family="Arial, Helvetica, sans-serif" text-anchor="middle">OPERAÇÃO BBS FOMENTO</text>

  ${linhaBruto}
  ${linhaJuros}
  ${blocoLiquido}
  ${footer}
</svg>`;
}

async function gerarImagemOperacaoBBS(dados) {
  const logoBase64 = fs.readFileSync(path.join(__dirname, "Logo-gw.png")).toString("base64");
  const svg = construirSVGOperacaoBBS(dados, logoBase64);
  return sharp(Buffer.from(svg)).png().toBuffer();
}


// ── Apontamento de produção a partir da ficha "Registro de Serviço
// Realizado" mandada pelo WhatsApp (pedido do João, 2026-11-20). Mesmas
// regras do clique no mapa da Folha: só serviço pendente, respeita reserva
// do Gesso e bloqueio do catálogo, produção só pra pintor/raspador ou
// "Remunerar por produção" (Tratamento qualquer um), e a conferência do
// ponto do dia (desde 2026-11-28 falta/sem entrada NÃO bloqueia; só entrada = saída
// automática 4h depois).
function categoriaServicoProducao(nome) {
  const n = (nome || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (n.includes("tratamento")) return "tratamento";
  if (/dem[a]?o\s*0?1|\bdm\s*0?1/.test(n)) return "demao1";
  if (/dem[a]?o\s*0?2|\bdm\s*0?2/.test(n)) return "demao2";
  if (n.includes("pasta")) return "gesso";
  if (n.includes("emassamento")) return "massa";
  if (/pint\w*\s+(do\s+)?teto/.test(n)) return "pintura_teto";
  if (n.includes("texturado em teto") && n.includes("wc")) return "textura_teto_wc";
  if (n.includes("texturado em teto")) return "textura_teto_sala";
  if (n.includes("textura") && (n.includes("parede") || n.includes("predes") || n.includes("cozinha"))) return "textura_parede_wc";
  return null;
}

// Diferença de no máximo 1 letra (troca, sobra ou falta) — letra de mão
// difícil: "Ivan" lido no lugar de "Iran" (pedido do João, 2026-11-27).
function _quaseIgual(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, dif = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++dif > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return dif + (a.length - i) + (b.length - j) <= 1;
}

function _tokensNome(s) {
  return (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z]+/).filter(t => t.length > 1);
}

async function processarApontamentoProducao(registros, aplicar) {
  process.env.TZ = "America/Sao_Paulo";
  const [funcSnap, locaisSnap, servSnap, cfgSnap] = await Promise.all([
    db.collection("funcionarios").get(),
    db.collection("locais").get(),
    db.collection("servicos").get(),
    db.collection("configuracoes").doc("geral").get()
  ]);
  if (aplicar && cfgSnap.exists && cfgSnap.data().folhaBloqueada === true) {
    return { sucesso: false, erro: "folha_bloqueada", mensagem: "A Folha está travada pra revisão — nada foi apontado. Destrave a Folha e tente de novo." };
  }
  const funcs = funcSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(f => f.ativo !== false);
  const catalogo = new Map(servSnap.docs.map(d => [d.id, d.data()]));
  const localPorIdent = new Map(locaisSnap.docs.map(d => [String(d.data().identificacao || "").toUpperCase(), d]));

  const itens = [];
  const saidasACriar = new Map(); // funcId|iso -> { func, entrada }
  const alteracoes = new Map();   // localDocId -> [{ idx, servico, func, dataRegistro }]

  for (const reg of (registros || [])) {
    const alvo = _tokensNome(reg.funcionarioNome);
    const casa = igual => funcs.filter(f => {
      const t = _tokensNome(f.nome);
      const [menor, maior] = alvo.length <= t.length ? [alvo, t] : [t, alvo];
      return menor.length && menor.every(x => maior.some(y => igual(x, y)));
    });
    // Primeiro exato; se não achar ninguém, tolera 1 letra por palavra
    // (só vale se der um único funcionário).
    let candidatos = casa((x, y) => x === y);
    if (!candidatos.length) candidatos = casa(_quaseIgual);
    const base = { funcionario: reg.funcionarioNome, data: reg.data };
    if (candidatos.length !== 1) {
      itens.push({ ...base, ok: false, motivo: candidatos.length ? `nome ambíguo: ${candidatos.map(f => f.nome).join(" / ")}` : "funcionário não encontrado no cadastro" });
      continue;
    }
    const func = candidatos[0];
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(String(reg.data || "").trim());
    if (!m) { itens.push({ ...base, funcionario: func.nome, ok: false, motivo: "data inválida (use DD/MM/AAAA)" }); continue; }
    const ano = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const dia = new Date(ano, Number(m[2]) - 1, Number(m[1]));
    const dataBR = `${String(dia.getDate()).padStart(2, "0")}/${String(dia.getMonth() + 1).padStart(2, "0")}/${dia.getFullYear()}`;
    const iso = `${dia.getFullYear()}-${String(dia.getMonth() + 1).padStart(2, "0")}-${String(dia.getDate()).padStart(2, "0")}`;

    // Ponto do dia
    const [pts, ocs] = await Promise.all([
      db.collection("pontos").where("funcionarioId", "==", func.id).get(),
      db.collection("ocorrencias").where("funcionarioId", "==", func.id).get()
    ]);
    const doDia = pts.docs.map(d => d.data()).filter(p => p.timestamp && p.timestamp.toDate().toDateString() === dia.toDateString());
    const entradas = doDia.filter(p => p.tipo === "entrada").map(p => p.timestamp.toDate()).sort((a, b) => a - b);
    const temSaida = doDia.some(p => p.tipo === "saida");
    const falta = ocs.docs.map(d => d.data()).some(o => o.dataISO === iso && (o.tipo === "falta" || o.tipo === "suspensao"));
    let avisoPonto = "";
    // Estar ou não na obra no dia NÃO impede o registro: a ficha pode trazer
    // serviço concluído em dias anteriores (pedido do João, 2026-11-28).
    // O ponto só serve pra completar a saída de quem bateu só a entrada.
    if (!falta && entradas.length && !temSaida) {
      const saida = new Date(entradas[0].getTime() + 4 * 3600000);
      saidasACriar.set(`${func.id}|${iso}`, { func, saida });
      avisoPonto = `só entrada no ponto — saída automática às ${saida.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })} (entrada + 4h)`;
    }

    // KL1, KEL1, K1, "KEL 1", "Kel-1"... = K1 (idem K2) — 2026-11-28.
    // KL01/KL02 (com zero) também — 2026-12-15.
    const mCond = /K\D*0?([12])/.exec(String(reg.condominio || "").toUpperCase());
    const cond = mCond ? "K" + mCond[1] : String(reg.condominio || "").toUpperCase().replace(/^KE?L/, "K");
    const bloco = String(reg.bloco || "").toUpperCase().trim();
    // Conferência com o código escrito na linha (achado real, 2026-12-15:
    // ficha do Ivanildo com "KL02F04" foi lançada em K1F04). Se o texto
    // transcrito trouxer o código e o condomínio/bloco não baterem, trava.
    const mCod = /K\s*E?\s*L?\s*-?\s*0?([12])\s*([A-K])\s*\d/i.exec(String(reg.textoServico || ""));
    if (mCod && ("K" + mCod[1] !== cond || mCod[2].toUpperCase() !== bloco)) {
      itens.push({ ...base, funcionario: func.nome, data: dataBR, ok: false, motivo: `condomínio/bloco lido (${cond}${bloco}) não bate com o escrito na linha ("${reg.textoServico}") — confira e mande nova foto` });
      continue;
    }
    const producao = ["PINTOR", "RASPADOR"].includes(String(func.cargo || "").toUpperCase()) || func.porProducao === true;
    // Sem serviço ou sem apartamento lido = ficha não entendida; trava (antes
    // passava como "lançada, 0 serviços" — Antônio, "Mona", 2026-11-27).
    if (!(reg.servicos || []).length) {
      itens.push({ ...base, funcionario: func.nome, data: dataBR, ok: false, motivo: `serviço não identificado na ficha${reg.textoServico ? ` (escrito: "${reg.textoServico}")` : ""}` });
      continue;
    }
    if (!(reg.apartamentos || []).length) {
      itens.push({ ...base, funcionario: func.nome, data: dataBR, ok: false, motivo: "apartamento não identificado na ficha" });
      continue;
    }
    for (const apRaw of (reg.apartamentos || [])) {
      const ap = String(apRaw).replace(/\D/g, "");
      // Térreo no mapa tem 2 dígitos (K1E09, K1E10); na ficha vem "009"/"010"
      // — tira os zeros a mais e completa até 2 (2026-11-28).
      const apNum = String(parseInt(ap || "0", 10));
      const ident = `${cond}${bloco}${apNum.length === 1 ? "0" + apNum : apNum}`;
      const localDoc = localPorIdent.get(ident) || localPorIdent.get(`${cond}${bloco}${ap}`);
      for (const cat of (reg.servicos || [])) {
        const it = { funcionario: func.nome, data: dataBR, local: ident, servico: cat };
        if (!localDoc) { itens.push({ ...it, ok: false, motivo: "apartamento não existe no mapa" }); continue; }
        const servs = localDoc.data().servicos || [];
        const idx = servs.findIndex(sv => categoriaServicoProducao((catalogo.get(sv.id) || {}).nome || sv.nome) === cat);
        if (idx < 0) { itens.push({ ...it, ok: false, motivo: "serviço não encontrado nesse apartamento" }); continue; }
        const sv = servs[idx];
        const cat_ = catalogo.get(sv.id) || {};
        it.servico = cat_.nomeMapa || cat_.nome || sv.nome;
        // Achado real (18/12 e 30/12/2026): o "1" do apto do 1º andar vem
        // colado na letra do bloco e a leitura descarta ("KL2J107" lido J07).
        // Se o apto de 2 dígitos já foi feito e o mesmo serviço está pendente
        // no "1xx" do mesmo bloco, avisa a provável troca na mensagem.
        const dica = () => {
          if (apNum.length > 2) return "";
          const alt = `${cond}${bloco}1${apNum.length === 1 ? "0" + apNum : apNum}`;
          const altDoc = localPorIdent.get(alt);
          if (!altDoc) return "";
          const altSv = (altDoc.data().servicos || []).find(x => categoriaServicoProducao((catalogo.get(x.id) || {}).nome || x.nome) === cat);
          return altSv && altSv.status === "pendente"
            ? ` — ATENÇÃO: no ${alt} esse serviço está pendente. Se a ficha diz ${alt}, a leitura perdeu o "1": reescreva o código com o 1 bem separado da letra do bloco (ex.: ${alt.slice(0, 2)} ${bloco} 1${alt.slice(-2)}) e mande nova foto`
            : "";
        };
        if (sv.status === "em_pagamento") { itens.push({ ...it, ok: false, motivo: `já está na folha${sv.funcionario ? " (" + sv.funcionario.nome + ")" : ""}${dica()}` }); continue; }
        if (sv.status === "concluido") { itens.push({ ...it, ok: false, motivo: "já foi pago" + dica() }); continue; }
        if (sv.reservadoPara && sv.reservadoPara.id !== func.id) { itens.push({ ...it, ok: false, motivo: `reservado para ${sv.reservadoPara.nome}` }); continue; }
        if (cat_.liberadoFolha === false) { itens.push({ ...it, ok: false, motivo: "serviço bloqueado pra apontamento no catálogo" }); continue; }
        if (cat !== "tratamento" && !producao) { itens.push({ ...it, ok: false, motivo: "funcionário não é de produção (só Tratamento)" }); continue; }
        // Mesmo serviço do mesmo apartamento 2x na ficha: pagaria em dobro → trava.
        if ((alteracoes.get(localDoc.id) || []).some(a => a.idx === idx)) { itens.push({ ...it, ok: false, motivo: "serviço repetido na ficha (mesmo apartamento)" }); continue; }
        const valor = (cat_.mdo || 0) + (cat === "tratamento" && String(func.cargo || "").toLowerCase().includes("pintor") ? 10 : 0);
        itens.push({ ...it, ok: true, valor, ...(avisoPonto ? { aviso: avisoPonto } : {}) });
        if (!alteracoes.has(localDoc.id)) alteracoes.set(localDoc.id, []);
        alteracoes.get(localDoc.id).push({ idx, func, dataRegistro: dataBR });
      }
    }
  }

  const liberados = itens.filter(i => i.ok);
  const resumo = { liberados: liberados.length, comProblema: itens.length - liberados.length, valorTotal: liberados.reduce((t, i) => t + i.valor, 0), itens };
  // Regra do João (2026-11-21): a ficha vale inteira ou nada. Rasura
  // inutiliza o documento; qualquer item em conflito com o mapa trava tudo
  // — corrige a ficha (nova foto) ou o mapa é alterado pelo PIN 2248 com a
  // senha 6535. Sem lançamento parcial.
  const rasuras = (registros || []).filter(r => r.rasura).map(r => `${r.funcionarioNome} (${r.data}, bloco ${r.bloco})${r.rasuraDescricao ? ": " + r.rasuraDescricao : ""}`);
  const problemas = itens.filter(i => !i.ok).map(i => `${i.funcionario} — ${i.local || "?"} ${i.servico || ""} (${i.data}): ${i.motivo}`);
  if (rasuras.length || problemas.length) {
    const alerta = "⚠️ FICHA NÃO LANÇADA — nada foi apontado na folha.\n\n"
      + (rasuras.length ? `RASURA (inutiliza o documento):\n${rasuras.map(x => "• " + x).join("\n")}\n\n` : "")
      + (problemas.length ? `CONFLITO COM O MAPA:\n${problemas.map(x => "• " + x).join("\n")}\n\n` : "")
      + "Para lançar, uma das duas:\n1) Corrigir a ficha (refazer sem rasura) e mandar nova foto pra nova leitura; ou\n2) Pedir a alteração do mapa ao responsável pelo sistema.";
    return { sucesso: false, bloqueado: true, erro: "ficha_com_pendencias", alerta, ...resumo };
  }
  if (!liberados.length) {
    return { sucesso: false, bloqueado: true, erro: "nada_para_lancar", alerta: "⚠️ FICHA NÃO LANÇADA — não encontrei nenhum serviço pra apontar nessa ficha. Confira se o serviço e os apartamentos estão escritos de forma legível e mande nova foto.", ...resumo };
  }
  if (!aplicar) return { sucesso: true, simulacao: true, ...resumo };

  for (const [localId, alts] of alteracoes) {
    const ref = db.collection("locais").doc(localId);
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      const servs = [...(snap.data().servicos || [])];
      alts.forEach(({ idx, func, dataRegistro }) => {
        if (!servs[idx] || servs[idx].status !== "pendente") return; // mudou no meio, não sobrescreve
        servs[idx] = { ...servs[idx], status: "em_pagamento",
          funcionario: { id: func.id, nome: func.nome, cargo: func.cargo || "" }, dataRegistro };
      });
      tx.update(ref, { servicos: servs });
    });
  }
  for (const { func, saida } of saidasACriar.values()) {
    await db.collection("pontos").add({
      funcionarioId: func.id, funcionarioNome: func.nome || "", cargo: func.cargo || "",
      tipo: "saida", timestamp: admin.firestore.Timestamp.fromDate(saida),
      saidaAutomaticaProducao: true, localizacao: null
    });
  }
  return { sucesso: true, mensagem: `${liberados.length} serviço(s) apontado(s) na folha.`, ...resumo };
}

async function executarFerramenta(nome, input, apiKeyValue) {
  if (nome === "listar_funcionarios") {
    const snap = await db.collection("funcionarios").orderBy("nome").get();
    return snap.docs.map(d => ({ id: d.id, nome: d.data().nome }));
  }

  if (nome === "registrar_ponto") {
    const { funcionarioId, funcionarioNome, tipo, data, horario, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }

    const funcionarioDoc = await db.collection("funcionarios").doc(funcionarioId).get();
    if (!funcionarioDoc.exists) {
      return { sucesso: false, erro: "funcionario_invalido", mensagem: "funcionarioId não corresponde a nenhum funcionário real. Chame listar_funcionarios de novo para pegar o ID correto antes de tentar novamente." };
    }

    const dataBase = data
      ? new Date(data + "T00:00:00-03:00")
      : new Date(new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }) + "T00:00:00-03:00");

    let timestamp;
    if (horario) {
      const [h, m] = horario.split(":").map(Number);
      timestamp = new Date(dataBase.getTime() + h * 3600000 + m * 60000);
    } else if (data) {
      const agora = new Date();
      timestamp = new Date(dataBase.getTime() + (agora.getUTCHours() * 3600000 + agora.getUTCMinutes() * 60000 + agora.getUTCSeconds() * 1000));
    } else {
      timestamp = new Date();
    }

    const diaInicio = dataBase;
    const diaFim = new Date(dataBase.getTime() + 24 * 3600000 - 1);
    const existente = await db.collection("pontos")
      .where("funcionarioId", "==", funcionarioId)
      .where("tipo", "==", tipo)
      .where("timestamp", ">=", diaInicio)
      .where("timestamp", "<=", diaFim)
      .limit(1).get();

    if (!existente.empty) {
      const docId = existente.docs[0].id;
      await db.collection("pontos").doc(docId).update({ timestamp });
      return { sucesso: true, id: docId, funcionarioNome, tipo, horario: horario || "hora atual", acao: "atualizado" };
    }

    const ref = await db.collection("pontos").add({ funcionarioId, funcionarioNome, tipo, timestamp, localizacao: null });
    return { sucesso: true, id: ref.id, funcionarioNome, tipo, horario: horario || "hora atual", acao: "criado" };
  }

  if (nome === "consultar_ponto") {
    const { funcionarioId, data } = input;
    // Mesmo cuidado de funcionarioRegistrouEntradaAte: construir o fim do dia
    // direto com o offset -03:00 em vez de .setHours(), que opera no fuso
    // LOCAL do processo (UTC) e faria o "fim do dia" cair às 20:59 em
    // Brasília em vez de 23:59, excluindo pontos batidos à noite.
    const dataStr = data || new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const dataRef = new Date(dataStr + "T00:00:00-03:00");
    const dataFim = new Date(dataStr + "T23:59:59.999-03:00");

    if (!funcionarioId) {
      const snapTodos = await db.collection("pontos")
        .where("timestamp", ">=", dataRef)
        .where("timestamp", "<=", dataFim)
        .orderBy("timestamp").get();
      if (snapTodos.empty) return { registros: [], mensagem: "Nenhum registro de ponto nessa data." };
      return snapTodos.docs.map(d => {
        const dd = d.data();
        const ts = dd.timestamp.toDate();
        const hora = ts.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
        return { id: d.id, funcionarioId: dd.funcionarioId, funcionarioNome: dd.funcionarioNome, tipo: dd.tipo, hora };
      });
    }

    const snap = await db.collection("pontos")
      .where("funcionarioId", "==", funcionarioId)
      .where("timestamp", ">=", dataRef)
      .where("timestamp", "<=", dataFim)
      .orderBy("timestamp").get();
    return snap.docs.map(d => {
      const dd = d.data();
      const ts = dd.timestamp.toDate();
      const hora = ts.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
      return { id: d.id, tipo: dd.tipo, hora };
    });
  }

  if (nome === "consultar_ponto_periodo") {
    const { funcionarioId, data_inicio, data_fim } = input;
    if (!data_inicio || !data_fim) {
      return { erro: "parametros_invalidos", mensagem: "data_inicio e data_fim são obrigatórios." };
    }
    const inicio = new Date(data_inicio + "T00:00:00-03:00");
    const fim = new Date(data_fim + "T23:59:59-03:00");

    let query = db.collection("pontos")
      .where("timestamp", ">=", inicio)
      .where("timestamp", "<=", fim);
    if (funcionarioId) query = query.where("funcionarioId", "==", funcionarioId);
    const snap = await query.orderBy("timestamp").get();

    const porDia = {};
    for (let d = new Date(inicio); d <= fim; d.setDate(d.getDate() + 1)) {
      porDia[d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" })] = [];
    }

    snap.docs.forEach(d => {
      const dd = d.data();
      const ts = dd.timestamp.toDate();
      const diaISO = ts.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      const hora = ts.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
      if (!porDia[diaISO]) porDia[diaISO] = [];
      porDia[diaISO].push({
        id: d.id,
        tipo: dd.tipo,
        hora,
        ...(funcionarioId ? {} : { funcionarioId: dd.funcionarioId, funcionarioNome: dd.funcionarioNome })
      });
    });

    return {
      periodo: { inicio: data_inicio, fim: data_fim },
      dias: Object.keys(porDia).sort().map(dia => ({ data: dia, registros: porDia[dia] }))
    };
  }

  if (nome === "ultimo_registro_ponto") {
    const { funcionarioId } = input;
    const snap = await db.collection("pontos")
      .where("funcionarioId", "==", funcionarioId)
      .orderBy("timestamp", "desc")
      .limit(1)
      .get();

    if (snap.empty) return { encontrado: false, mensagem: "Nenhum registro de ponto encontrado para esse funcionário." };

    const dd = snap.docs[0].data();
    const ts = dd.timestamp.toDate();
    const loc = dd.localizacao;

    return {
      encontrado: true,
      funcionarioNome: dd.funcionarioNome,
      tipo: dd.tipo,
      data: ts.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }),
      hora: ts.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }),
      localizacao: (loc && (loc.lat || loc.lng)) ? {
        lat: loc.lat,
        lng: loc.lng,
        link: `https://www.google.com/maps?q=${loc.lat},${loc.lng}`
      } : null
    };
  }

  if (nome === "extrato_refeicoes") {
    return calcularExtratoRefeicoes(input.data_inicio, input.data_fim);
  }

  if (nome === "extrato_refeicoes_imagem") {
    const dados = await calcularExtratoRefeicoes(input.data_inicio, input.data_fim);
    if (!dados.dias.length) {
      return { sucesso: false, erro: "sem_dados", mensagem: "Nenhum registro de ponto encontrado nesse período." };
    }

    try {
      const buffer = await gerarImagemExtrato(dados);
      await enviarFotoTelegram(
        buffer,
        `extrato-refeicoes-${input.data_inicio}-a-${input.data_fim}.png`,
        `Extrato de Refeições — ${dados.periodo.inicio.split("-").reverse().join("/")} a ${dados.periodo.fim.split("-").reverse().join("/")}`
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_geracao_ou_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: "Imagem do extrato de refeições gerada e enviada pelo Telegram com sucesso.",
      totais: dados.totais,
      periodosJaPagos: dados.periodosJaPagos
    };
  }

  // Mesmo leiaute nominal do relatório automático diário (relatorioRefeicoesHoje
  // — nome de cada funcionário sob CAFÉ DA MANHÃ/ALMOÇO, não só a contagem
  // como em extrato_refeicoes_imagem), mas pra UM dia à escolha (não só hoje).
  // Pedido pelo João pra conseguir mandar o relatório de dias específicos
  // pro Telegram enquanto o WhatsApp automático está fora do ar.
  if (nome === "extrato_refeicoes_nomes_imagem") {
    const dados = await calcularRefeicoesHojeComNomes(input.data);
    try {
      const buffer = await gerarImagemRefeicoesHoje(dados);
      await enviarFotoTelegram(
        buffer,
        `refeicoes-${input.data}.png`,
        `Refeições — ${input.data.split("-").reverse().join("/")}`
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_geracao_ou_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: "Imagem do relatório de refeições (com nomes) gerada e enviada pelo Telegram com sucesso.",
      cafe: dados.cafeNomes.length,
      almoco: dados.almocoNomes.length
    };
  }

  if (nome === "extrato_ponto_individual_imagem") {
    const { funcionarioId, data_inicio, data_fim } = input;
    const dados = await calcularExtratoPonto(funcionarioId, data_inicio, data_fim);
    if (!dados.funcionarioNome) {
      return { sucesso: false, erro: "funcionario_invalido", mensagem: "funcionarioId não corresponde a nenhum funcionário real. Chame listar_funcionarios de novo para pegar o ID correto antes de tentar novamente." };
    }
    if (!dados.dias.length) {
      return { sucesso: false, erro: "sem_dados", mensagem: "Nenhum registro de ponto encontrado para esse funcionário nesse período." };
    }

    try {
      const buffer = await gerarImagemExtratoPonto(dados);
      await enviarFotoTelegram(
        buffer,
        `extrato-ponto-${dados.funcionarioNome.replace(/\s+/g, "-")}-${data_inicio}-a-${data_fim}.png`,
        `Extrato de Ponto — ${dados.funcionarioNome} — ${data_inicio.split("-").reverse().join("/")} a ${data_fim.split("-").reverse().join("/")}`
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_geracao_ou_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: "Imagem do extrato de ponto gerada e enviada pelo Telegram com sucesso.",
      funcionarioNome: dados.funcionarioNome,
      totais: dados.totais
    };
  }

  if (nome === "extrato_folha_funcionario_imagem") {
    const { funcionarioNome, folhaId } = input;
    const dados = await buscarExtratoFolhaFuncionario(funcionarioNome, folhaId);

    if (dados.erro === "sem_folha") {
      return { sucesso: false, erro: "sem_folha", mensagem: "Nenhuma folha de pagamento encontrada no sistema." };
    }
    if (dados.erro === "folha_nao_encontrada") {
      return { sucesso: false, erro: "folha_nao_encontrada", mensagem: "O folhaId informado não corresponde a nenhuma folha." };
    }
    if (dados.erro === "funcionario_nao_encontrado") {
      return { sucesso: false, erro: "funcionario_nao_encontrado", mensagem: `Nenhum funcionário chamado "${funcionarioNome}" encontrado nessa folha.` };
    }
    if (dados.erro === "nome_ambiguo") {
      return {
        sucesso: false,
        erro: "nome_ambiguo",
        mensagem: `Mais de um funcionário bate com "${funcionarioNome}" nessa folha — pergunte ao usuário qual dos dois e chame de novo com o nome completo.`,
        nomesEncontrados: dados.nomesEncontrados
      };
    }

    try {
      const buffer = await gerarImagemExtratoFolha(dados);
      await enviarFotoTelegram(
        buffer,
        `extrato-folha-${dados.funcionarioNome.replace(/\s+/g, "-")}.png`,
        `Extrato de Folha — ${dados.funcionarioNome}${dados.folhaData ? " — " + dados.folhaData : ""}`
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_geracao_ou_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: "Imagem do extrato de folha gerada e enviada pelo Telegram com sucesso.",
      funcionarioNome: dados.funcionarioNome,
      subtotal: dados.subtotal
    };
  }

  if (nome === "extrato_adiantamentos_funcionario_imagem") {
    const { funcionarioNome, apenasPagos } = input;
    const dados = await buscarExtratoAdiantamentosFuncionario(funcionarioNome, !!apenasPagos);

    if (dados.erro === "funcionario_nao_encontrado") {
      return { sucesso: false, erro: "funcionario_nao_encontrado", mensagem: `Nenhum funcionário chamado "${funcionarioNome}" encontrado.` };
    }
    if (dados.erro === "nome_ambiguo") {
      return {
        sucesso: false,
        erro: "nome_ambiguo",
        mensagem: `Mais de um funcionário bate com "${funcionarioNome}" — pergunte ao usuário qual dos dois e chame de novo com o nome completo.`,
        nomesEncontrados: dados.nomesEncontrados
      };
    }
    if (!dados.itens.length) {
      return {
        sucesso: false,
        erro: "sem_dados",
        mensagem: apenasPagos
          ? `Nenhum adiantamento já pago/descontado encontrado para ${dados.funcionarioNome}.`
          : `Nenhum adiantamento em aberto encontrado para ${dados.funcionarioNome}.`
      };
    }

    try {
      const buffer = await gerarImagemExtratoAdiantamentos(dados);
      await enviarFotoTelegram(
        buffer,
        `adiantamentos-${dados.funcionarioNome.replace(/\s+/g, "-")}.png`,
        `Adiantamentos ${apenasPagos ? "pagos" : "em aberto"} — ${dados.funcionarioNome}`
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_geracao_ou_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: "Imagem do extrato de adiantamentos gerada e enviada pelo Telegram com sucesso.",
      funcionarioNome: dados.funcionarioNome,
      apenasPagos: !!apenasPagos,
      total: dados.total
    };
  }

  if (nome === "enviar_extrato_adiantamentos_whatsapp") {
    const { funcionarioNome, destinatarioNome, apenasPagos } = input;
    const dados = await buscarExtratoAdiantamentosFuncionario(funcionarioNome, !!apenasPagos);

    if (dados.erro === "funcionario_nao_encontrado") {
      return { sucesso: false, erro: "funcionario_nao_encontrado", mensagem: `Nenhum funcionário chamado "${funcionarioNome}" encontrado.` };
    }
    if (dados.erro === "nome_ambiguo") {
      return {
        sucesso: false,
        erro: "nome_ambiguo",
        mensagem: `Mais de um funcionário bate com "${funcionarioNome}" — pergunte ao usuário qual dos dois e chame de novo com o nome completo.`,
        nomesEncontrados: dados.nomesEncontrados
      };
    }
    if (!dados.itens.length) {
      return {
        sucesso: false,
        erro: "sem_dados",
        mensagem: apenasPagos
          ? `Nenhum adiantamento já pago/descontado encontrado para ${dados.funcionarioNome}.`
          : `Nenhum adiantamento em aberto encontrado para ${dados.funcionarioNome}.`
      };
    }

    const dest = await buscarTelefoneDestinatario(destinatarioNome);
    if (dest.erro === "destinatario_nao_encontrado") {
      return { sucesso: false, erro: "destinatario_nao_encontrado", mensagem: `Nenhum funcionário nem contato chamado "${destinatarioNome}" encontrado pra enviar. Se for alguém que não é funcionário, cadastre em Contatos primeiro.` };
    }
    if (dest.erro === "nome_ambiguo") {
      return {
        sucesso: false,
        erro: "nome_ambiguo",
        mensagem: `Mais de um nome bate com "${destinatarioNome}" — pergunte ao usuário qual dos dois e chame de novo com o nome completo.`,
        nomesEncontrados: dest.nomesEncontrados
      };
    }
    if (dest.erro === "sem_telefone") {
      return { sucesso: false, erro: "sem_telefone", mensagem: `${dest.nome} não tem telefone cadastrado.` };
    }

    try {
      const buffer = await gerarImagemExtratoAdiantamentos(dados);
      const destinatarios = [...new Set([dest.telefone, WHATSAPP_DESTINO])];
      await enviarImagemEvolution(
        buffer,
        `adiantamentos-${dados.funcionarioNome.replace(/\s+/g, "-")}.png`,
        `Adiantamentos ${apenasPagos ? "pagos" : "em aberto"} — ${dados.funcionarioNome}`,
        apiKeyValue,
        destinatarios
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_geracao_ou_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: `Imagem enviada por WhatsApp para ${dest.nome} e em cópia para o número fixo do responsável.`,
      funcionarioNome: dados.funcionarioNome,
      destinatarioNome: dest.nome,
      apenasPagos: !!apenasPagos,
      total: dados.total
    };
  }

  if (nome === "enviar_mensagem_whatsapp_grupo") {
    const { nomeGrupo, mensagem } = input;

    const achado = await buscarGrupoWhatsAppPorNome(nomeGrupo, apiKeyValue);
    if (achado.erro) return { sucesso: false, ...achado };

    try {
      await enviarWhatsAppEvolution(mensagem, apiKeyValue, [achado.grupo.id]);
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_envio", mensagem: err.message };
    }

    return { sucesso: true, mensagem: `Mensagem enviada pro grupo "${achado.grupo.subject}".`, grupoNome: achado.grupo.subject };
  }

  if (nome === "resumir_conversas_grupo_whatsapp") {
    const { nomeGrupo, destinatarioNome, data } = input;

    const achadoGrupo = await buscarGrupoWhatsAppPorNome(nomeGrupo, apiKeyValue);
    if (achadoGrupo.erro) return { sucesso: false, ...achadoGrupo };

    const diaISO = data || new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

    let mensagens;
    try {
      mensagens = await buscarMensagensGrupoDia(achadoGrupo.grupo.id, diaISO, apiKeyValue);
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_busca_mensagens", mensagem: err.message };
    }

    let resumo;
    try {
      resumo = await gerarResumoConversaGrupo(mensagens, achadoGrupo.grupo.subject, diaISO);
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_resumo", mensagem: err.message };
    }

    if (!destinatarioNome) {
      return { sucesso: true, grupoNome: achadoGrupo.grupo.subject, data: diaISO, totalMensagens: mensagens.length, resumo };
    }

    const dest = await buscarTelefoneDestinatario(destinatarioNome);
    if (dest.erro === "destinatario_nao_encontrado") {
      return { sucesso: false, erro: "destinatario_nao_encontrado", mensagem: `Nenhum funcionário nem contato chamado "${destinatarioNome}" encontrado pra enviar. Se for alguém que não é funcionário, cadastre em Contatos primeiro.` };
    }
    if (dest.erro === "nome_ambiguo") {
      return {
        sucesso: false,
        erro: "nome_ambiguo",
        mensagem: `Mais de um nome bate com "${destinatarioNome}" — pergunte ao usuário qual dos dois e chame de novo com o nome completo.`,
        nomesEncontrados: dest.nomesEncontrados
      };
    }
    if (dest.erro === "sem_telefone") {
      return { sucesso: false, erro: "sem_telefone", mensagem: `${dest.nome} não tem telefone cadastrado.` };
    }

    try {
      const destinatarios = [...new Set([dest.telefone, WHATSAPP_DESTINO])];
      await enviarWhatsAppEvolution(`Resumo do grupo "${achadoGrupo.grupo.subject}" — ${diaISO}\n\n${resumo}`, apiKeyValue, destinatarios);
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: `Resumo enviado por WhatsApp para ${dest.nome} e em cópia para o número fixo do responsável.`,
      grupoNome: achadoGrupo.grupo.subject,
      destinatarioNome: dest.nome,
      data: diaISO,
      totalMensagens: mensagens.length
    };
  }

  if (nome === "enviar_imagem_whatsapp_grupo") {
    const { imagemUrl, nomeGrupo, legenda } = input;
    if (!imagemUrl) return { sucesso: false, erro: "parametros_invalidos", mensagem: "imagemUrl é obrigatória — use a URL exata que veio no histórico da imagem recebida." };

    const achado = await buscarGrupoWhatsAppPorNome(nomeGrupo, apiKeyValue);
    if (achado.erro) return { sucesso: false, ...achado };

    let buffer;
    try {
      const respImg = await fetch(imagemUrl);
      if (!respImg.ok) return { sucesso: false, erro: "falha_baixar_imagem", mensagem: `Não consegui baixar a imagem (status ${respImg.status}).` };
      buffer = Buffer.from(await respImg.arrayBuffer());
    } catch (err) {
      return { sucesso: false, erro: "falha_baixar_imagem", mensagem: err.message };
    }

    try {
      await enviarImagemEvolution(buffer, "imagem.jpg", legenda || "", apiKeyValue, [achado.grupo.id]);
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_envio", mensagem: err.message };
    }

    return { sucesso: true, mensagem: `Imagem enviada pro grupo "${achado.grupo.subject}".`, grupoNome: achado.grupo.subject };
  }

  if (nome === "relatorio_ponto_hoje_imagem_grupo") {
    const { nomeGrupo } = input;

    const achado = await buscarGrupoWhatsAppPorNome(nomeGrupo, apiKeyValue);
    if (achado.erro) return { sucesso: false, ...achado };

    const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const dados = await calcularPontoHojeComNomes(hojeISO);
    const buffer = await gerarImagemPontoHoje(dados);

    try {
      await enviarImagemEvolution(buffer, `ponto-${hojeISO}.png`, "Ponto de Hoje", apiKeyValue, [achado.grupo.id]);
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_envio", mensagem: err.message };
    }

    return {
      sucesso: true,
      mensagem: `Relatório de ponto de hoje enviado pro grupo "${achado.grupo.subject}" (${dados.bateram.length}/${dados.totalAtivos} bateram ponto).`,
      grupoNome: achado.grupo.subject,
      bateram: dados.bateram.length,
      totalAtivos: dados.totalAtivos
    };
  }

  if (nome === "criar_contato") {
    const { nome: nomeContato, telefone, obs, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    if (!nomeContato || !telefone) {
      return { sucesso: false, erro: "parametros_invalidos", mensagem: "nome e telefone são obrigatórios." };
    }

    const nomeLimpo = nomeContato.trim();
    const telefoneLimpo = telefone.trim();
    const obsLimpo = (obs || "").trim();

    const snap = await db.collection("contatos").get();
    const alvo = normTexto(nomeLimpo);
    const existente = snap.docs.find(d => normTexto(d.data().nome) === alvo);

    if (existente) {
      await existente.ref.update({ telefone: telefoneLimpo, obs: obsLimpo });
      return { sucesso: true, acao: "atualizado", id: existente.id, nome: nomeLimpo, telefone: telefoneLimpo };
    }

    const ref = await db.collection("contatos").add({
      nome: nomeLimpo, telefone: telefoneLimpo, obs: obsLimpo,
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
    return { sucesso: true, acao: "criado", id: ref.id, nome: nomeLimpo, telefone: telefoneLimpo };
  }

  if (nome === "registrar_pagamento_refeicoes") {
    const { data_inicio, data_fim, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    if (!data_inicio || !data_fim) {
      return { sucesso: false, erro: "parametros_invalidos", mensagem: "data_inicio e data_fim são obrigatórios." };
    }

    // Recalcula do zero — nunca confia num total já dito antes na conversa.
    const dados = await calcularExtratoRefeicoes(data_inicio, data_fim);
    if (!dados.dias.length) {
      return { sucesso: false, erro: "sem_dados", mensagem: "Nenhum registro de ponto encontrado nesse período — nada a registrar." };
    }
    if (dados.periodosJaPagos.length) {
      return {
        sucesso: false,
        erro: "periodo_ja_pago",
        mensagem: "Esse período (ou parte dele) já foi registrado como pago antes. Confirme com o usuário se ele quer registrar mesmo assim (ex: se o período pedido agora só sobrepõe uma parte) antes de insistir.",
        periodosJaPagos: dados.periodosJaPagos
      };
    }

    const dataHojeBR = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
    const descricao = `Refeições (café da manhã e almoço) — ${data_inicio.split("-").reverse().join("/")} a ${data_fim.split("-").reverse().join("/")}`;

    const refContaPagar = db.collection("contasPagar").doc();
    const refPago = db.collection("refeicoesPagas").doc();
    const batch = db.batch();
    batch.set(refContaPagar, {
      data: dataHojeBR,
      descricao,
      valor: dados.totais.custoGeral,
      status: "aberto",
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
    batch.set(refPago, {
      dataInicio: data_inicio,
      dataFim: data_fim,
      totalCafe: dados.totais.cafeManha,
      totalAlmoco: dados.totais.almoco,
      custoTotal: dados.totais.custoGeral,
      contaPagarId: refContaPagar.id,
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
    await batch.commit();

    return {
      sucesso: true,
      mensagem: "Lançamento criado no Contas a Pagar e período marcado como pago.",
      contaPagarId: refContaPagar.id,
      valor: dados.totais.custoGeral,
      periodo: { inicio: data_inicio, fim: data_fim }
    };
  }

  if (nome === "consultar_contas_pagar") {
    const { status, busca } = input;
    const snap = await db.collection("contasPagar").orderBy("criadoEm", "desc").get();
    let itens = snap.docs.map(d => ({ id: d.id, ...d.data() }));

    if (status) {
      itens = itens.filter(c => (c.status || "").toLowerCase() === status.toLowerCase());
    }
    if (busca) {
      itens = itens.filter(c => (c.descricao || "").toLowerCase().includes(busca.toLowerCase()));
    }

    const totalAberto = itens.filter(c => c.status !== "baixado").reduce((s, c) => s + (Number(c.valor) || 0), 0);

    return {
      lancamentos: itens.slice(0, 50).map(c => ({
        id: c.id,
        data: c.data,
        descricao: c.descricao,
        valor: Number(c.valor) || 0,
        status: c.status || "aberto"
      })),
      totalAberto,
      quantidade: itens.length
    };
  }

  if (nome === "editar_conta_pagar") {
    const { id, descricao, valor, data, status, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("contasPagar").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado no Contas a Pagar." };

    const updates = {};
    if (descricao !== undefined) updates.descricao = descricao;
    if (valor !== undefined) updates.valor = Number(valor) || 0;
    if (data !== undefined) updates.data = data;
    if (status !== undefined) updates.status = status;

    await ref.update(updates);
    return { sucesso: true, id, atualizado: updates };
  }

  if (nome === "dar_baixa_conta_pagar") {
    const { id, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("contasPagar").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado no Contas a Pagar." };
    const atual = doc.data();
    if (atual.status === "baixado") {
      return { sucesso: false, erro: "ja_baixado", mensagem: "Esse lançamento já estava marcado como baixado — nada foi alterado.", descricao: atual.descricao, valor: atual.valor };
    }

    await ref.update({ status: "baixado" });
    return { sucesso: true, id, descricao: atual.descricao, valor: atual.valor };
  }

  if (nome === "excluir_conta_pagar") {
    const { id, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("contasPagar").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado no Contas a Pagar." };
    const atual = doc.data();

    await ref.delete();
    return {
      sucesso: true,
      mensagem: "Lançamento excluído permanentemente do Contas a Pagar.",
      id,
      descricao: atual.descricao,
      valor: atual.valor
    };
  }

  if (nome === "conferir_apontamento_producao") {
    return await processarApontamentoProducao(input.registros, false);
  }

  if (nome === "apontar_producao_folha") {
    if (input.senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    return await processarApontamentoProducao(input.registros, true);
  }

  if (nome === "registrar_boleto_contas_pagar") {
    const { descricao, valor, data, boletoUrl, boletoNomeArquivo, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    if (!descricao || !valor || !data || !boletoUrl) {
      return { sucesso: false, erro: "parametros_invalidos", mensagem: "descricao, valor, data e boletoUrl são obrigatórios." };
    }

    const refContaPagar = db.collection("contasPagar").doc();
    await refContaPagar.set({
      data,
      descricao,
      valor: Number(valor) || 0,
      status: "aberto",
      boletoUrl,
      ...(boletoNomeArquivo ? { boletoNomeArquivo } : {}),
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });

    return {
      sucesso: true,
      mensagem: "Lançamento criado no Contas a Pagar com o boleto anexado.",
      contaPagarId: refContaPagar.id,
      valor: Number(valor) || 0,
      data
    };
  }

  if (nome === "anexar_boleto_conta_pagar") {
    const { id, data, boletoUrl, boletoNomeArquivo, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    if (!boletoUrl) {
      return { sucesso: false, erro: "parametros_invalidos", mensagem: "boletoUrl é obrigatório." };
    }
    const ref = db.collection("contasPagar").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado no Contas a Pagar." };

    const atual = doc.data();
    const updates = { boletoUrl };
    if (boletoNomeArquivo) updates.boletoNomeArquivo = boletoNomeArquivo;
    const dataAlterada = data && data !== atual.data;
    if (dataAlterada) updates.data = data;
    await ref.update(updates);

    return {
      sucesso: true,
      mensagem: dataAlterada
        ? `Boleto anexado ao lançamento existente no Contas a Pagar. Data atualizada de ${atual.data} para ${data} (vencimento do boleto).`
        : "Boleto anexado ao lançamento existente no Contas a Pagar.",
      id,
      descricao: atual.descricao,
      valor: atual.valor,
      dataAnterior: atual.data,
      dataAtual: dataAlterada ? data : atual.data
    };
  }

  if (nome === "consultar_contas_receber") {
    const { status, busca } = input;
    const snap = await db.collection("contasReceber").orderBy("criadoEm", "desc").get();
    let itens = snap.docs.map(d => ({ id: d.id, ...d.data() }));

    if (status) {
      itens = itens.filter(c => (c.status || "").toLowerCase() === status.toLowerCase());
    }
    if (busca) {
      itens = itens.filter(c => (c.descricao || "").toLowerCase().includes(busca.toLowerCase()));
    }

    const totalAberto = itens.filter(c => c.status !== "baixado").reduce((s, c) => s + (Number(c.valor) || 0), 0);

    return {
      lancamentos: itens.slice(0, 50).map(c => ({
        id: c.id,
        data: c.data,
        descricao: c.descricao,
        valor: Number(c.valor) || 0,
        status: c.status || "aberto"
      })),
      totalAberto,
      quantidade: itens.length
    };
  }

  if (nome === "criar_conta_receber") {
    const { data, descricao, valor, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    if (!data || !descricao || !valor) {
      return { sucesso: false, erro: "parametros_invalidos", mensagem: "data, descricao e valor são obrigatórios." };
    }

    const refContaReceber = db.collection("contasReceber").doc();
    await refContaReceber.set({
      data,
      descricao,
      valor: Number(valor) || 0,
      status: "aberto",
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });

    return {
      sucesso: true,
      mensagem: "Lançamento criado no Contas a Receber.",
      contaReceberId: refContaReceber.id,
      valor: Number(valor) || 0,
      data
    };
  }

  if (nome === "editar_conta_receber") {
    const { id, descricao, valor, data, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("contasReceber").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado no Contas a Receber." };

    const updates = {};
    if (descricao !== undefined) updates.descricao = descricao;
    if (valor !== undefined) updates.valor = Number(valor) || 0;
    if (data !== undefined) updates.data = data;

    await ref.update(updates);
    return { sucesso: true, id, atualizado: updates };
  }

  if (nome === "dar_baixa_conta_receber") {
    const { id, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("contasReceber").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado no Contas a Receber." };
    const atual = doc.data();
    if (atual.status === "baixado") {
      return { sucesso: false, erro: "ja_baixado", mensagem: "Esse lançamento já estava marcado como recebido — nada foi alterado.", descricao: atual.descricao, valor: atual.valor };
    }

    const dataBaixa = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
    await ref.update({ status: "baixado", dataBaixa });
    return { sucesso: true, id, descricao: atual.descricao, valor: atual.valor };
  }

  if (nome === "excluir_conta_receber") {
    const { id, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("contasReceber").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado no Contas a Receber." };
    const atual = doc.data();

    await ref.delete();
    return { sucesso: true, id, descricao: atual.descricao, valor: atual.valor };
  }

  if (nome === "cancelar_ponto") {
    const { id, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("pontos").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Registro de ponto não encontrado." };

    await ref.delete();
    return { sucesso: true, id };
  }

  if (nome === "editar_ponto") {
    const { id, tipo, data, horario, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("pontos").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Registro de ponto não encontrado." };
    const antigo = doc.data();

    const dataBase = data
      ? new Date(data + "T00:00:00-03:00")
      : new Date(antigo.timestamp.toDate().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }) + "T00:00:00-03:00");

    let horaRef = horario;
    if (!horaRef) {
      horaRef = antigo.timestamp.toDate().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
    }
    const [h, m] = horaRef.split(":").map(Number);
    const novoTimestamp = new Date(dataBase.getTime() + h * 3600000 + m * 60000);
    const novoTipo = tipo || antigo.tipo;

    await db.collection("pontosHistorico").add({
      acao: "editado",
      funcionarioId: antigo.funcionarioId,
      funcionarioNome: antigo.funcionarioNome,
      registroAnterior: { tipo: antigo.tipo, timestamp: antigo.timestamp },
      registroNovo: { tipo: novoTipo, timestamp: novoTimestamp },
      realizadoEm: admin.firestore.FieldValue.serverTimestamp()
    });

    await ref.delete();
    const novoRef = await db.collection("pontos").add({
      funcionarioId: antigo.funcionarioId,
      funcionarioNome: antigo.funcionarioNome,
      tipo: novoTipo,
      timestamp: novoTimestamp,
      localizacao: antigo.localizacao || null
    });

    const novaHora = novoTimestamp.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
    const novaData = novoTimestamp.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
    return { sucesso: true, idAntigo: id, idNovo: novoRef.id, funcionarioNome: antigo.funcionarioNome, tipo: novoTipo, data: novaData, horario: novaHora };
  }

  if (nome === "listar_servicos") {
    const snap = await db.collection("servicos").get();
    return snap.docs
      .map(d => {
        const s = d.data();
        return { id: d.id, item: s.item || "", nome: s.nome || "", mdo: s.mdo || 0, medicao: s.medicao || 0, material: s.material || 0, obs: s.obs || "" };
      })
      .sort((a, b) => (parseFloat(a.item) || 999) - (parseFloat(b.item) || 999));
  }

  if (nome === "editar_servico") {
    const { id, mdo, medicao, material, obs, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("servicos").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Serviço não encontrado com esse id." };

    const atual = doc.data();
    const updates = {};
    if (mdo      !== undefined) updates.mdo      = mdo;
    if (medicao  !== undefined) updates.medicao  = medicao;
    if (material !== undefined) updates.material = material;
    if (obs      !== undefined) updates.obs      = obs;
    if (!Object.keys(updates).length) {
      return { sucesso: false, erro: "nada_alterado", mensagem: "Nenhum campo para atualizar foi fornecido." };
    }

    await ref.update(updates);

    // Se o mdo mudou, atualiza entradas correspondentes na folha aberta mais recente
    let folhaAtualizada = false;
    if (mdo !== undefined && mdo !== atual.mdo) {
      const nomeServico = atual.nome || "";
      const fSnap = await db.collection("folhas").orderBy("criadoEm", "desc").limit(1).get();
      if (!fSnap.empty) {
        const fDoc = fSnap.docs[0];
        const grupos = (fDoc.data().grupos || []).map(g => {
          const novosItens = (g.itens || []).map(item => {
            if (!item.firestoreLocalId) return item;
            if (item.servico !== nomeServico) return item;
            folhaAtualizada = true;
            return { ...item, valor: mdo };
          });
          const novoSubtotal = novosItens.reduce((s, it) => s + Number(it.valor || 0), 0);
          return { ...g, itens: novosItens, subtotal: novoSubtotal };
        });
        if (folhaAtualizada) {
          const totalGeral = grupos.reduce((s, g) => s + (g.subtotal || 0), 0);
          await fDoc.ref.update({ grupos, totalGeral });
        }
      }
    }

    return {
      sucesso: true,
      id,
      nome: atual.nome,
      alteracoes: updates,
      folhaAtualizada,
      mensagem: folhaAtualizada
        ? `"${atual.nome}" atualizado. A folha aberta também foi ajustada com o novo valor.`
        : `"${atual.nome}" atualizado com sucesso.`
    };
  }

  if (nome === "consultar_caixa") {
    const { data_inicio, data_fim, origem, busca, resumo } = input;

    const parseDMY = (s) => {
      if (!s) return null;
      const [d, m, y] = s.split("/").map(Number);
      return new Date(y, m - 1, d);
    };

    const snap = await db.collection("lancamentos").orderBy("criadoEm", "desc").get();
    let itens = snap.docs.map(d => ({ id: d.id, ...d.data() }));

    if (data_inicio || data_fim) {
      const di = parseDMY(data_inicio);
      const df = data_fim ? new Date(parseDMY(data_fim).setHours(23,59,59,999)) : null;
      itens = itens.filter(l => {
        const [dd, mm, yy] = (l.data || "").split("/").map(Number);
        const ld = new Date(yy, mm - 1, dd);
        if (di && ld < di) return false;
        if (df && ld > df) return false;
        return true;
      });
    }

    if (origem) {
      itens = itens.filter(l => (l.origem || "").toLowerCase().includes(origem.toLowerCase()));
    }

    if (busca) {
      const buscaNorm = normCodigo(busca);
      itens = itens.filter(l => {
        const desc = l.descricao || "";
        if (desc.toLowerCase().includes(busca.toLowerCase())) return true;
        if (normCodigo(desc).includes(buscaNorm)) return true;
        return false;
      });
    }

    const totalEntradas = itens.reduce((s, l) => s + (Number(l.entrada) || 0), 0);
    const totalSaidas   = itens.reduce((s, l) => s + (Number(l.saida)   || 0), 0);
    const saldo = totalEntradas - totalSaidas;

    if (resumo) {
      return { totalEntradas, totalSaidas, saldo, quantidade: itens.length };
    }

    return {
      lancamentos: itens.slice(0, 50).map(l => ({
        id: l.id,
        data: l.data,
        descricao: l.descricao,
        entrada: Number(l.entrada) || 0,
        saida:   Number(l.saida)   || 0,
        origem:  l.origem || ""
      })),
      totalEntradas,
      totalSaidas,
      saldo,
      quantidade: itens.length
    };
  }

  if (nome === "criar_lancamento_caixa") {
    const { data, origem, descricao, entrada, saida, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = await db.collection("lancamentos").add({
      data,
      origem: (origem || "").toUpperCase(),
      descricao: descricao || "",
      entrada: Number(entrada) || 0,
      saida: Number(saida) || 0,
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
    return { sucesso: true, id: ref.id };
  }

  if (nome === "editar_lancamento_caixa") {
    const { id, data, origem, descricao, entrada, saida, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("lancamentos").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado." };

    const updates = {};
    if (data !== undefined) updates.data = data;
    if (origem !== undefined) updates.origem = origem.toUpperCase();
    if (descricao !== undefined) updates.descricao = descricao;
    if (entrada !== undefined) updates.entrada = Number(entrada) || 0;
    if (saida !== undefined) updates.saida = Number(saida) || 0;

    await ref.update(updates);
    return { sucesso: true, id };
  }

  if (nome === "excluir_lancamento_caixa") {
    const { id, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const ref = db.collection("lancamentos").doc(id);
    const doc = await ref.get();
    if (!doc.exists) return { sucesso: false, erro: "nao_encontrado", mensagem: "Lançamento não encontrado." };

    await ref.delete();
    return { sucesso: true, id };
  }

  if (nome === "gerar_planilha_medicoes") {
    const snap = await db.collection("medicoes").get();
    const medicoes = snap.docs
      .map(d => ({ id: d.id, ...d.data(), numero: numeroBM(d.data().nome) }))
      .filter(m => m.numero !== null && !ehTratamentoMedicao(m))
      .sort((a, b) => a.numero - b.numero);

    if (medicoes.length === 0) {
      return { sucesso: false, erro: "sem_dados", mensagem: "Nenhum boletim BM01 a BM09 encontrado nas medições cadastradas." };
    }

    const workbook = new ExcelJS.Workbook();

    const resumo = workbook.addWorksheet("Resumo");
    resumo.columns = [
      { header: "Boletim", key: "nome", width: 14 },
      { header: "Data", key: "data", width: 12 },
      { header: "Valor Medido", key: "valor", width: 16 },
      { header: "Descontos", key: "descontos", width: 14 },
      { header: "Valor NF", key: "valorNotaFiscal", width: 14 }
    ];
    medicoes.forEach(m => resumo.addRow({
      nome: m.nome || "",
      data: m.data || "",
      valor: m.valor || 0,
      descontos: m.descontos || 0,
      valorNotaFiscal: m.valorNotaFiscal || 0
    }));
    resumo.getRow(1).font = { bold: true };

    const itensSheet = workbook.addWorksheet("Itens");
    itensSheet.columns = [
      { header: "Boletim", key: "boletim", width: 14 },
      { header: "Item", key: "apartamento", width: 10 },
      { header: "Serviço", key: "servico", width: 40 },
      { header: "Quantidade", key: "quantidade", width: 12 },
      { header: "Valor", key: "valor", width: 14 }
    ];
    medicoes.forEach(m => (m.itens || []).forEach(it => itensSheet.addRow({
      boletim: m.nome || "",
      apartamento: it.apartamento || "",
      servico: it.servico || "",
      quantidade: it.quantidade || 0,
      valor: it.valor || 0
    })));
    itensSheet.getRow(1).font = { bold: true };

    const buffer = await workbook.xlsx.writeBuffer();
    const filename = `medicoes_bm01-09_${Date.now()}.xlsx`;

    try {
      await enviarDocumentoTelegram(
        Buffer.from(buffer),
        filename,
        `Planilha de medições BM01 a BM09 (${medicoes.length} boletins)`
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_envio_telegram", mensagem: err.message };
    }

    return {
      sucesso: true,
      quantidadeBoletins: medicoes.length,
      boletins: medicoes.map(m => m.nome),
      mensagem: "Planilha gerada e enviada pelo Telegram com sucesso."
    };
  }

  if (nome === "gerar_planilha_mapa") {
    const [locaisSnap, servicosSnap] = await Promise.all([
      db.collection("locais").orderBy("identificacao", "asc").get(),
      db.collection("servicos").get()
    ]);

    const nomesMapa = {};
    servicosSnap.docs.forEach(d => {
      const s = d.data();
      if (s.nomeMapa) nomesMapa[d.id] = s.nomeMapa;
    });

    const linhas = [];
    locaisSnap.docs.forEach(d => {
      const local = d.data();
      const ident = local.identificacao || d.id;
      // Sem "^" de propósito: identificações podem ter um prefixo de
      // torre/fase antes do bloco (ex: "K2A01" = torre K2, bloco A) — pega
      // só a letra do bloco imediatamente antes do número final.
      const blocoMatch = String(ident).match(/([A-Za-z]+)\d+$/);
      const bloco = blocoMatch ? blocoMatch[1].toUpperCase() : "";
      (local.servicos || []).forEach(s => {
        if (s.status !== "concluido") return;
        linhas.push({
          bloco,
          apartamento: ident,
          servico: (s.id && nomesMapa[s.id]) || s.nome || "",
          executor: (s.executor && s.executor.nome) || "",
          dataPagamento: s.dataPagamento || "",
          valorPago: s.valorPago || 0
        });
      });
    });

    if (linhas.length === 0) {
      return { sucesso: false, erro: "sem_dados", mensagem: "Nenhum serviço concluído encontrado no Mapa de Obra." };
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Mapa de Obra");
    sheet.columns = [
      { header: "Bloco", key: "bloco", width: 10 },
      { header: "Apartamento", key: "apartamento", width: 14 },
      { header: "Serviço", key: "servico", width: 30 },
      { header: "Executor", key: "executor", width: 24 },
      { header: "Data Pagamento", key: "dataPagamento", width: 16 },
      { header: "Valor Pago", key: "valorPago", width: 14 }
    ];
    linhas.forEach(l => sheet.addRow(l));
    sheet.getRow(1).font = { bold: true };

    const buffer = await workbook.xlsx.writeBuffer();
    const filename = `mapa_obra_${Date.now()}.xlsx`;

    try {
      await enviarDocumentoTelegram(
        Buffer.from(buffer),
        filename,
        `Planilha do Mapa de Obra — serviços concluídos (${linhas.length} itens)`
      );
    } catch (err) {
      console.error(err);
      return { sucesso: false, erro: "falha_envio_telegram", mensagem: err.message };
    }

    return {
      sucesso: true,
      quantidadeServicos: linhas.length,
      mensagem: "Planilha do Mapa de Obra gerada e enviada pelo Telegram com sucesso."
    };
  }

  if (nome === "consultar_servicos_funcionario") {
    const { funcionarioNome, local, status = "concluido" } = input;
    const localNorm = local ? normCodigo(local) : null;
    const snap = await db.collection("locais").get();
    const resultados = [];
    snap.docs.forEach(doc => {
      const ident = doc.data().identificacao || doc.id;
      if (localNorm && normCodigo(ident) !== localNorm) return;
      const servicos = doc.data().servicos || [];
      servicos.forEach(s => {
        const execNome = s.executor && s.executor.nome ? s.executor.nome : (s.funcionario && s.funcionario.nome ? s.funcionario.nome : "");
        if (funcionarioNome && !execNome.toLowerCase().includes(funcionarioNome.toLowerCase())) return;
        if (status !== "todos" && s.status !== status) return;
        resultados.push({ local: ident, servico: s.nome, status: s.status, dataPagamento: s.dataPagamento || "", valorPago: s.valorPago || 0 });
      });
    });
    return resultados;
  }

  if (nome === "criar_local") {
    const { identificacoes, area, tipo, senha } = input;
    if (senha !== SENHA_ALTERACAO_BANCO) {
      return { sucesso: false, erro: "senha_invalida", mensagem: "Senha incorreta. Peça a senha de autorização ao usuário para alterar o banco de dados." };
    }
    const lista = Array.isArray(identificacoes) ? identificacoes.map(v => String(v || "").trim()).filter(Boolean) : [];
    if (lista.length === 0) {
      return { sucesso: false, erro: "identificacoes_obrigatorias", mensagem: "Informe a lista de identificações dos locais a criar (identificacoes). Nunca invente uma identificação genérica pra um bloco inteiro — pergunte ao usuário a lista exata antes." };
    }

    // Mesmo padrão de todo local já existente: cada um começa com TODOS os
    // serviços atuais do sistema, "pendente" (é o que sincronizarNovosServicos,
    // em locais/app.js, converge com o tempo pros locais criados manualmente).
    const servicosSnap = await db.collection("servicos").get();
    const servicosBase = servicosSnap.docs.map(d => {
      const s = d.data();
      return { id: d.id, nome: s.nome || "", status: "pendente", ...(s.item ? { item: s.item } : {}) };
    });

    const criados = [];
    const duplicados = [];
    for (const raw of lista) {
      const identificacaoNorm = raw.toUpperCase();
      const existe = await db.collection("locais").where("identificacao", "==", identificacaoNorm).limit(1).get();
      if (!existe.empty) { duplicados.push(identificacaoNorm); continue; }
      const ref = await db.collection("locais").add({
        tipo: tipo || "Apartamento",
        identificacao: identificacaoNorm,
        area: Number(area) || 0,
        servicos: servicosBase,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      criados.push({ id: ref.id, identificacao: identificacaoNorm });
    }

    const listaCriados = criados.map(c => c.identificacao).join(", ");
    const listaDuplicados = duplicados.join(", ");
    return {
      sucesso: criados.length > 0,
      criados,
      duplicados,
      quantidadeServicosPorLocal: servicosBase.length,
      mensagem: criados.length === 0
        ? `Nenhum local criado — todas as identificações já existiam: ${listaDuplicados}.`
        : `Criado(s) ${criados.length} local(is) (${listaCriados}), cada um com ${servicosBase.length} serviço(s) pendente(s).${duplicados.length ? ` Já existiam e foram ignorados: ${listaDuplicados}.` : ""}`
    };
  }

  return { erro: "ferramenta desconhecida" };
}

// ── Boleto em PDF recebido pelo WhatsApp ────────────────────────────────

// Baixa o PDF de uma mensagem de documento recebida via Evolution API.
// "msg" é o registro cru retornado por /chat/findMessages (tem .key e .message).
// FORMATO DO REQUEST/RESPONSE NÃO TESTADO CONTRA A INSTÂNCIA REAL — isolado
// nesta função de propósito pra ser fácil de ajustar só aqui se o formato
// da Evolution instalada na VM for diferente do documentado.
async function baixarMediaEvolution(msg, apiKeyValue) {
  const resp = await fetch(`${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${EVOLUTION_INSTANCE}`, {
    method: "POST",
    headers: { "apikey": apiKeyValue, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: { key: { id: msg.key.id, remoteJid: msg.key.remoteJid, fromMe: msg.key.fromMe } },
      convertToMp4: false
    })
  });

  if (!resp.ok) {
    const respText = await resp.text();
    throw new Error(`getBase64FromMediaMessage falhou: status ${resp.status} - ${respText.slice(0, 300)}`);
  }

  const json = await resp.json().catch(() => null);
  if (!json || typeof json.base64 !== "string") {
    logger.error("[baixarMediaEvolution] resposta em formato inesperado", {
      camposRecebidos: json ? Object.keys(json) : null
    });
    throw new Error("Resposta do getBase64FromMediaMessage não trouxe o campo 'base64' esperado — ver log [baixarMediaEvolution] pra ajustar o parsing.");
  }

  return Buffer.from(json.base64, "base64");
}

// Salva o anexo (boleto em PDF ou foto de documento) no Cloud Storage e
// retorna uma URL permanente com token de download — funciona independente
// das storage.rules, porque a posse do token já concede leitura (mesmo
// mecanismo que getDownloadURL() do SDK cliente usa por trás).
async function uploadBoletoStorage(buffer, nomeArquivo, contentType = "application/pdf") {
  const bucket = admin.storage().bucket();
  const token = crypto.randomUUID();
  const nomeSanitizado = String(nomeArquivo || "boleto.pdf").replace(/[^\w.\-]/g, "_");
  const caminho = `boletos/${token}-${nomeSanitizado}`;

  const file = bucket.file(caminho);
  await file.save(buffer, {
    metadata: { contentType, metadata: { firebaseStorageDownloadTokens: token } }
  });

  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(caminho)}?alt=media&token=${token}`;
}

async function uploadComprovanteStorage(buffer, nomeArquivo, contentType) {
  const bucket = admin.storage().bucket();
  const token = crypto.randomUUID();
  const nomeSanitizado = String(nomeArquivo || "comprovante").replace(/[^\w.\-]/g, "_");
  const caminho = `comprovantes/${token}-${nomeSanitizado}`;

  const file = bucket.file(caminho);
  await file.save(buffer, {
    metadata: { contentType: contentType || "application/octet-stream", metadata: { firebaseStorageDownloadTokens: token } }
  });

  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(caminho)}?alt=media&token=${token}`;
}

// Upload de comprovante de pagamento do Caixa via Cloud Function em vez de
// direto do navegador — o upload client-side (Storage SDK) estava falhando
// com "storage/unknown" no Safari iOS mesmo com Storage Rules e CORS do
// bucket corretos (testado via REST direto, funcionou); rotear pelo Admin
// SDK no servidor evita de vez qualquer questão de CORS/protocolo resumable
// no navegador, mesmo padrão já usado (e comprovadamente estável) pros
// boletos recebidos por WhatsApp.
exports.uploadComprovanteCaixa = onCall(
  { timeoutSeconds: 60, memory: "256MiB", cors: true, invoker: "public" },
  async (request) => {
    const { base64, nomeArquivo, contentType } = request.data || {};
    if (!base64) throw new HttpsError("invalid-argument", "base64 é obrigatório.");
    const buffer = Buffer.from(base64, "base64");
    const url = await uploadComprovanteStorage(buffer, nomeArquivo, contentType);
    return { url };
  }
);

// Exclui um arquivo do Storage a partir da URL pública (comprovantes/ ou
// boletos/) — usado tanto no Caixa quanto em Contas a Pagar pra remover um
// anexo. Mesma razão de rodar no servidor (Admin SDK) em vez do cliente:
// evita qualquer questão de CORS/protocolo com o Storage SDK no navegador.
exports.excluirComprovante = onCall(
  { timeoutSeconds: 30, memory: "256MiB", cors: true, invoker: "public" },
  async (request) => {
    const { url } = request.data || {};
    if (!url) throw new HttpsError("invalid-argument", "url é obrigatória.");
    const m = /\/o\/([^?]+)/.exec(url);
    if (!m) throw new HttpsError("invalid-argument", "URL inválida.");
    const caminho = decodeURIComponent(m[1]);
    const bucket = admin.storage().bucket();
    try {
      await bucket.file(caminho).delete();
    } catch (e) {
      if (e.code !== 404) throw e;
    }
    return { sucesso: true };
  }
);

// Prompt de extração de dados de boleto (texto → JSON). Mandado como texto
// puro pro Claude (não imagem) — a maioria dos boletos gerados por banco tem
// texto embutido no PDF, não são digitalizados/escaneados.
function montarPromptBoleto(textoPdf) {
  return `O texto abaixo foi extraído de um boleto bancário brasileiro em PDF, ou de uma guia de pagamento tipo GPS/INSS (via extração de texto bruto — pode vir com espaçamento estranho, colunas misturadas ou quebras de linha fora do lugar, isso é normal e não indica erro).

Extraia 3 campos:

1. "descricao": uma descrição curta e útil pra um lançamento financeiro — geralmente o nome do beneficiário/cedente (quem vai receber o pagamento). Se houver informação complementar relevante (número da nota fiscal/fatura, referência, "condomínio", "aluguel", competência/mês), inclua de forma concisa. Não invente informação que não está no texto. Só use "Boleto - [nome do sacado/pagador]" como último recurso, se não conseguir identificar o beneficiário de jeito nenhum.

2. "valor": o "Valor do Documento" (valor total a pagar). Use ponto como separador decimal, sem "R$" e sem separador de milhar. Não confunda com valores de desconto, juros, multa ou "(=) Valor Cobrado" a menos que seja a única informação de valor disponível no texto.

3. "vencimento": a data de vencimento, formato DD/MM/AAAA.

CASO ESPECIAL — Guia da Previdência Social (GPS/INSS) OU Documento de Arrecadação de Receitas Federais (DARF/sistema SENDA) relativo a INSS: esse tipo de documento não tem "beneficiário" no sentido tradicional (o pagamento é sempre pro INSS/governo, nunca uma empresa/pessoa) — MESMO que o nome/razão social de uma empresa apareça bem destacado no documento, esse é sempre o PAGADOR (quem está pagando), nunca o beneficiário, e NUNCA deve virar a "descricao". Reconheça pelos termos "GPS", "Guia da Previdência Social", "INSS", "Código de Pagamento", "NIT/PIS/PASEP", "Competência", "Documento de Arrecadação de Receitas Federais", "CONTR PREV", "CP SEGURADOS", "SEGURADO-EMPREGADO/AVULSO" ou "Período de Apuração" (esse último formato, mais novo, é emitido pelo sistema SENDA da Receita Federal e substituiu a antiga guia GPS em papel — tem CNPJ/Razão Social do pagador bem no topo, não deixe isso confundir). Nesse caso use como "descricao" algo como "INSS — Competência MM/AAAA" (o mês/ano de referência da contribuição pode aparecer rotulado como "Competência" OU como "Período de Apuração"/"PA") — se não estiver visível, use só "INSS - Guia da Previdência Social". O "valor" é o "Valor Total do Documento" (some principal + multa/juros se vierem separados e o total não aparecer pronto); o "vencimento" é a "Data de Vencimento"/data limite de pagamento normal.

CASO ESPECIAL — Documento de Arrecadação do Simples Nacional (DAS), inclusive parcelamento (DAS de PARCSN): também emitido pelo sistema SENDA, reconheça pelos termos "Documento de Arrecadação do Simples Nacional", "SIMPLES NACIONAL", "DAS", "DAS de PARCSN", "Número do Parcelamento"/"Parcela" ou "Composição do Documento de Arrecadação" com códigos tipo COFINS/CSLL/ICMS/INSS/IRPJ/PIS "- SIMPLES NACIONAL". Assim como no caso do INSS, o CNPJ/Razão Social no topo é o PAGADOR (contribuinte cujo imposto está sendo pago), não um beneficiário tradicional — mas aqui, diferente do INSS, inclua esse nome na "descricao" (ele identifica DE QUEM é o imposto, importante quando há vários documentos assim de empresas diferentes). Monte a "descricao" como "Simples Nacional - [Razão Social]" e, se for parcelamento, acrescente "- Parcela X/Y" (do campo "Parcela"); se for um DAS normal (não parcelado), acrescente o mês/ano do "Período de Apuração" quando não for "Diversos". O "valor" é o "Valor Total do Documento". Pra "vencimento": se o documento tiver os dois campos "Data de Vencimento" E "Pagar este documento até" com datas DIFERENTES, use sempre "Pagar este documento até" (é o prazo real — a "Data de Vencimento" pode ser uma data antiga de referência, já vencida, em documentos pagos em atraso ou parcelados); se só um dos dois aparecer, use esse.

DICA (opcional, só use se ajudar): boletos brasileiros têm uma "linha digitável" de 47-48 dígitos, onde os últimos ~14 dígitos do último campo codificam de forma determinística um fator de vencimento (dias corridos desde 07/10/1997) e o valor em centavos. Se localizar essa linha claramente no texto, pode usar como checagem cruzada — mas é só um bônus: se não tiver certeza de como decodificá-la, ignore e confie nos campos escritos por extenso no boleto/guia.

Retorne APENAS um objeto JSON (sem texto antes ou depois, sem markdown), neste formato exato:
{"descricao":"Nome do Beneficiário Ltda - NF 1234","valor":1150.00,"vencimento":"20/08/2026"}

Se o texto não parecer ser de um boleto nem de uma guia de pagamento (GPS/INSS/DAS), ou os campos essenciais (valor/vencimento) não puderem ser identificados com confiança razoável, retorne exatamente:
{"descricao":null,"valor":null,"vencimento":null}

TEXTO DO BOLETO/GUIA:
"""
${textoPdf.slice(0, 6000)}
"""`;
}

// Chama o Claude pra extrair descrição/valor/vencimento do texto de um
// boleto. Retorna null se o Claude não conseguiu extrair com confiança
// (texto ilegível, não é boleto etc) — só lança erro em falha técnica real.
async function extrairDadosBoletoTexto(textoPdf) {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": anthropicApiKey.value(),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 500,
      messages: [{ role: "user", content: montarPromptBoleto(textoPdf) }]
    })
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Claude retornou status ${resp.status} ao extrair dados do boleto: ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const texto = (data.content && data.content.find(b => b.type === "text") || {}).text || "";
  const match = texto.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Resposta do Claude não trouxe JSON reconhecível ao extrair dados do boleto.");

  const resultado = JSON.parse(match[0]);
  if (resultado.descricao === null || resultado.valor === null || resultado.vencimento === null) return null;

  return {
    descricao: String(resultado.descricao || "").trim(),
    valor: Number(resultado.valor) || 0,
    vencimento: String(resultado.vencimento || "").trim()
  };
}

// Fallback pra quando pdf-parse não consegue extrair texto utilizável — achado
// ao vivo, 2026-10-14: guias emitidas pelo sistema SENDA da Receita Federal
// (substituiu a GPS em papel) usam uma fonte embutida com codificação não
// padrão, e pdf-parse lê isso como lixo (texto ilegível/mojibake) mesmo o PDF
// sendo perfeitamente legível visualmente. Manda o PDF inteiro DIRETO pro
// Claude como anexo (igual o Claude já consegue ler visualmente, sem depender
// da camada de texto quebrada) em vez de extrair texto primeiro.
async function extrairDadosBoletoPdfDireto(pdfBase64) {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": anthropicApiKey.value(),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 500,
      messages: [{
        role: "user",
        content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdfBase64 } },
          { type: "text", text: montarPromptBoletoImagem().replace(/A imagem em anexo é a foto de/, "O PDF em anexo é") }
        ]
      }]
    })
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Claude retornou status ${resp.status} ao extrair dados do PDF direto: ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const texto = (data.content && data.content.find(b => b.type === "text") || {}).text || "";
  const match = texto.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Resposta do Claude não trouxe JSON reconhecível ao extrair dados do PDF direto.");

  const resultado = JSON.parse(match[0]);
  if (resultado.descricao === null || resultado.valor === null || resultado.vencimento === null) return null;

  return {
    descricao: String(resultado.descricao || "").trim(),
    valor: Number(resultado.valor) || 0,
    vencimento: String(resultado.vencimento || "").trim()
  };
}

// Pipeline completo de um boleto em PDF recebido: baixa → sobe pro Storage
// (SEMPRE, mesmo se a extração falhar depois — nunca perde o anexo) → lê o
// texto → extrai os campos. Sempre retorna uma mensagem sintética pronta pra
// entrar no fluxo normal do assistente.
async function processarBoletoPdf(msg, docMsg, apiKeyValue) {
  const buffer = await baixarMediaEvolution(msg, apiKeyValue);
  const nomeArquivo = docMsg.fileName || `boleto-${Date.now()}.pdf`;
  const boletoUrl = await uploadBoletoStorage(buffer, nomeArquivo);

  let textoPdf = "";
  try {
    const dadosPdf = await pdfParse(buffer);
    textoPdf = (dadosPdf.text || "").trim();
  } catch (e) {
    logger.error("[processarBoletoPdf] falha ao ler texto do PDF", { erro: e.message });
  }

  let dados;
  if (textoPdf) {
    try {
      dados = await extrairDadosBoletoTexto(textoPdf);
    } catch (e) {
      logger.error("[processarBoletoPdf] falha ao extrair dados via Claude (texto)", { erro: e.message });
      dados = undefined;
    }
  }

  // Sem texto utilizável (PDF escaneado como imagem) OU o texto veio mas o
  // Claude não conseguiu confiar nele (pode ser mojibake de fonte com
  // codificação não padrão, caso real das guias INSS/SENDA, 2026-10-14) —
  // tenta de novo mandando o PDF inteiro direto, sem depender da camada de
  // texto.
  if (!dados) {
    try {
      dados = await extrairDadosBoletoPdfDireto(buffer.toString("base64"));
    } catch (e) {
      logger.error("[processarBoletoPdf] falha ao extrair dados via Claude (PDF direto)", { erro: e.message });
      dados = undefined;
    }
  }

  if (!dados) {
    return `[BOLETO RECEBIDO EM PDF]
Não foi possível identificar os dados do arquivo "${nomeArquivo}" automaticamente, nem lendo o texto nem o PDF direto. O arquivo já foi salvo em: ${boletoUrl}
Peça ao usuário pra informar manualmente descrição, valor e data de vencimento, e só então chame registrar_boleto_contas_pagar usando exatamente esta boletoUrl.`;
  }

  return `[BOLETO RECEBIDO EM PDF]
Dados extraídos automaticamente do arquivo "${nomeArquivo}" (podem estar errados — confirme com o usuário, dando chance de corrigir, e peça a senha de autorização antes de registrar):
descricao: "${dados.descricao}"
valor: ${dados.valor}
vencimento: "${dados.vencimento}"
boletoUrl: "${boletoUrl}" (SEMPRE repassar esse valor EXATO pra registrar_boleto_contas_pagar, nunca inventar ou alterar essa URL)
boletoNomeArquivo: "${nomeArquivo}"`;
}

// Mesma extração de descricao/valor/vencimento do boleto em PDF, mas pra
// foto de um documento (boleto, comprovante, nota) — a imagem costuma ter
// ruído de foto real (borrão, reflexo, ângulo, iluminação), diferente do
// texto limpo extraído de um PDF nativo.
function montarPromptBoletoImagem() {
  return `A imagem em anexo é a foto de um documento financeiro brasileiro (boleto, comprovante, nota de cobrança, ou guia de pagamento tipo GPS/INSS), tirada com celular — pode ter ângulo torto, reflexo, sombra ou partes desfocadas, isso é normal.

Extraia 3 campos:

1. "descricao": uma descrição curta e útil pra um lançamento financeiro — geralmente o nome do beneficiário/cedente (quem vai receber o pagamento). Se houver informação complementar relevante (número da nota fiscal/fatura, referência, "condomínio", "aluguel", competência/mês), inclua de forma concisa. Não invente informação que não está visível na imagem. Só use "Boleto - [nome do sacado/pagador]" como último recurso, se não conseguir identificar o beneficiário de jeito nenhum.

2. "valor": o "Valor do Documento" (valor total a pagar). Use ponto como separador decimal, sem "R$" e sem separador de milhar. Não confunda com valores de desconto, juros, multa ou "(=) Valor Cobrado" a menos que seja a única informação de valor disponível.

3. "vencimento": a data de vencimento, formato DD/MM/AAAA.

CASO ESPECIAL — Guia da Previdência Social (GPS/INSS) OU Documento de Arrecadação de Receitas Federais (DARF/sistema SENDA) relativo a INSS: esse tipo de documento não tem "beneficiário" no sentido tradicional (o pagamento é sempre pro INSS/governo, nunca uma empresa/pessoa) — MESMO que o nome/razão social de uma empresa apareça bem destacado no documento, esse é sempre o PAGADOR (quem está pagando), nunca o beneficiário, e NUNCA deve virar a "descricao". Reconheça pelos termos "GPS", "Guia da Previdência Social", "INSS", "Código de Pagamento", "NIT/PIS/PASEP", "Competência", "Documento de Arrecadação de Receitas Federais", "CONTR PREV", "CP SEGURADOS", "SEGURADO-EMPREGADO/AVULSO" ou "Período de Apuração" (esse último formato, mais novo, é emitido pelo sistema SENDA da Receita Federal e substituiu a antiga guia GPS em papel — tem CNPJ/Razão Social do pagador bem no topo, não deixe isso confundir). Nesse caso use como "descricao" algo como "INSS — Competência MM/AAAA" (o mês/ano de referência da contribuição pode aparecer rotulado como "Competência" OU como "Período de Apuração"/"PA") — se não estiver visível, use só "INSS - Guia da Previdência Social". O "valor" é o "Valor Total do Documento"; o "vencimento" é a "Data de Vencimento"/data limite de pagamento normal.

CASO ESPECIAL — Documento de Arrecadação do Simples Nacional (DAS), inclusive parcelamento (DAS de PARCSN): também emitido pelo sistema SENDA, reconheça pelos termos "Documento de Arrecadação do Simples Nacional", "SIMPLES NACIONAL", "DAS", "DAS de PARCSN", "Número do Parcelamento"/"Parcela" ou "Composição do Documento de Arrecadação" com códigos tipo COFINS/CSLL/ICMS/INSS/IRPJ/PIS "- SIMPLES NACIONAL". Assim como no caso do INSS, o CNPJ/Razão Social no topo é o PAGADOR (contribuinte cujo imposto está sendo pago), não um beneficiário tradicional — mas aqui, diferente do INSS, inclua esse nome na "descricao" (ele identifica DE QUEM é o imposto, importante quando há vários documentos assim de empresas diferentes). Monte a "descricao" como "Simples Nacional - [Razão Social]" e, se for parcelamento, acrescente "- Parcela X/Y" (do campo "Parcela"); se for um DAS normal (não parcelado), acrescente o mês/ano do "Período de Apuração" quando não for "Diversos". O "valor" é o "Valor Total do Documento". Pra "vencimento": se o documento tiver os dois campos "Data de Vencimento" E "Pagar este documento até" com datas DIFERENTES, use sempre "Pagar este documento até" (é o prazo real — a "Data de Vencimento" pode ser uma data antiga de referência, já vencida, em documentos pagos em atraso ou parcelados); se só um dos dois aparecer, use esse.

Retorne APENAS um objeto JSON (sem texto antes ou depois, sem markdown), neste formato exato:
{"descricao":"Nome do Beneficiário Ltda - NF 1234","valor":1150.00,"vencimento":"20/08/2026"}

Se a imagem não parecer ser de um documento financeiro, estiver ilegível, ou os campos essenciais (valor/vencimento) não puderem ser identificados com confiança razoável, retorne exatamente:
{"descricao":null,"valor":null,"vencimento":null}`;
}

async function extrairDadosBoletoImagem(imageBase64, mimeType) {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": anthropicApiKey.value(),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 500,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mimeType || "image/jpeg", data: imageBase64 } },
          { type: "text", text: montarPromptBoletoImagem() }
        ]
      }]
    })
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Claude retornou status ${resp.status} ao extrair dados da imagem do boleto: ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const texto = (data.content && data.content.find(b => b.type === "text") || {}).text || "";
  const match = texto.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Resposta do Claude não trouxe JSON reconhecível ao extrair dados da imagem do boleto.");

  const resultado = JSON.parse(match[0]);
  if (resultado.descricao === null || resultado.valor === null || resultado.vencimento === null) return null;

  return {
    descricao: String(resultado.descricao || "").trim(),
    valor: Number(resultado.valor) || 0,
    vencimento: String(resultado.vencimento || "").trim()
  };
}

// Pipeline completo de uma foto de documento recebida: baixa → sobe pro
// Storage (SEMPRE, mesmo se a extração falhar depois — nunca perde o anexo)
// → manda pro Claude (visão) extrair os campos. Sempre retorna uma mensagem
// sintética pronta pra entrar no fluxo normal do assistente — mesmo padrão
// de processarBoletoPdf, só que pra imagem em vez de PDF com texto.
// Lê a ficha "Registro de Serviço Realizado" (papel da obra) — devolve
// null se a foto não for essa ficha.
async function extrairRegistroServicoImagem(imageBase64, mimeType) {
  // Lista dos funcionários ativos: com letra de mão difícil, a leitura escolhe
  // o nome entre os cadastrados (ex.: "Ivan" x "Iran" — 2026-11-27).
  let nomesCadastro = "";
  try {
    const fs = await db.collection("funcionarios").get();
    nomesCadastro = fs.docs.map(d => d.data()).filter(f => f.ativo !== false && f.nome).map(f => f.nome).sort().join("; ");
  } catch (e) { logger.warn("[extrairRegistroServico] sem lista de funcionários", { erro: e.message }); }
  const prompt = `Esta foto pode ser uma ficha em papel "REGISTRO DE SERVIÇO REALIZADO" de uma obra (campos: Nome do funcionário, Data, Setor, BL, APT, Serviço realizado, Observação), com um ou mais blocos preenchidos à mão.
Se NÃO for essa ficha, responda só: {"tipo":"outro"}
Se for, responda só um JSON: {"tipo":"registro_servico","modelo":"linhas" ou "antigo","registros":[{"funcionarioNome":"...","data":"DD/MM/AAAA","condominio":"K1 ou K2","bloco":"letra","apartamentos":["06"],"servicos":["..."],"textoServico":"texto como escrito","observacao":"..."}]}
Rasura: se algum campo de um bloco estiver riscado, sobrescrito, com corretivo ou rabiscado (ex: número do APT riscado), marque nesse bloco "rasura": true e "rasuraDescricao": "onde"; senão "rasura": false.
"modelo": "linhas" quando a ficha NÃO tem os campos SETOR, BL e APT (só Nome, Data, as linhas de SERVIÇO REALIZADO e Assinatura) e cada linha traz o serviço e o código do apartamento (ex: "Massa Apt KL1E009"); "antigo" quando a ficha tem os campos SETOR / BL / APT ou OBSERVAÇÃO.
Modelo por linhas: cada linha do SERVIÇO REALIZADO é "Serviço; Apt <código>", com o código no formato KL1D101 / KEL1D101 / K1D101 = condomínio K1, bloco D, apartamento 101 (KL2/KEL2/K2 = K2; a letra depois do número do condomínio é o bloco; o resto é o apartamento). O código às vezes vem com zero: KL01/KEL01 = K1 e KL02/KEL02 = K2 (ex.: "KL02F04" = K2, bloco F, apto 04; "KL01A102" = K1, bloco A, apto 102) — o algarismo depois do zero é o condomínio; nunca troque 1 por 2. Apartamento: térreo tem 2 dígitos (01 a 10) e 1º andar tem 3 dígitos começando com 1 (101 a 110). O "1" do 1º andar costuma vir colado na letra do bloco e parecer parte dela (ex.: "KL2J104" = bloco J, apto 104 — NÃO é J04; "KL1E101" = bloco E, apto 101): conte todos os algarismos depois da letra do bloco e nunca descarte o 1 inicial. Em textoServico copie o código do apartamento exatamente como está escrito. Nesse modelo gere UM registro POR LINHA, com o funcionário e a data do cabeçalho, apartamentos com só esse apartamento e servicos com só o serviço dessa linha — mesmo que a linha se repita (não junte nem descarte linhas repetidas). "Textura parede WC/cozinha" = textura_parede_wc; "Textura teto" / "Textura sala" / "Textura quartos" = textura_teto_sala; "Textura WC" / "Textura teto WC" = textura_teto_wc; "Massa" = massa (emassamento) — na letra do encarregado "Massa" costuma parecer "Mona", "Mosa" ou "Mana": leia como Massa; "Dm1", "Demão 1" ou "Dm1/Massa" = demao1; "Dm2", "Demão 2" ou "Dm2/Lixa" = demao2. Se a linha disser só "Textura" (ou "Textur", abreviado), sem dizer onde, = textura_teto_sala (textura de teto da sala e quartos — pedido do João).
Regras: um item por bloco preenchido. Setor KL1/KEL1/K1 (com ou sem espaço, maiúscula ou minúscula) = "K1"; KL2/KEL2/K2 = "K2". Ano com 2 dígitos vira 20AA. Apartamentos: junte o campo APT e os números listados na Observação (ex: "Apt: 03, 103, 102 e 104" = ["03","103","102","104"]); ignore número riscado. servicos = categorias, só destas: tratamento, gesso (gesso em pasta / mão de gesso), massa (emassamento / mão de massa), textura_teto_sala, textura_teto_wc, textura_parede_wc, pintura_teto, demao1, demao2. Ex: "Aplicação de 2 mão de gesso e 1 mão de massa" = ["gesso","massa"]; "Emassamento" = ["massa"].${nomesCadastro ? `
Funcionários cadastrados (a letra é de mão e pode ser difícil): ${nomesCadastro}. Em funcionarioNome escreva o nome como está no cadastro quando a escrita for compatível com um deles (ex: "Ivan Augusto" escrito à mão quando o cadastro tem "Iran Augusto" → use o do cadastro). Se não for compatível com nenhum, escreva como está na ficha.` : ""}`;
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": anthropicApiKey.value(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    // Saída estruturada (tool_use forçado) em vez de JSON em texto livre:
    // achado real, 2026-12-11 — ficha de 9 linhas do Antônio voltou com
    // JSON quebrado ("Expected ',' or ']'...", truncado em 1500 tokens) e o
    // bot ficou mudo. O input da ferramenta sempre chega como objeto válido.
    body: JSON.stringify({
      model: "claude-sonnet-5", max_tokens: 8000,
      tools: [{
        name: "resultado_ficha",
        description: "Devolve a leitura da foto no formato pedido.",
        input_schema: {
          type: "object",
          properties: {
            tipo: { type: "string", enum: ["registro_servico", "outro"] },
            modelo: { type: "string", enum: ["linhas", "antigo"] },
            registros: { type: "array", items: { type: "object", properties: {
              funcionarioNome: { type: "string" }, data: { type: "string" }, condominio: { type: "string" },
              bloco: { type: "string" }, apartamentos: { type: "array", items: { type: "string" } },
              servicos: { type: "array", items: { type: "string" } }, textoServico: { type: "string" },
              observacao: { type: "string" }, rasura: { type: "boolean" }, rasuraDescricao: { type: "string" }
            } } }
          },
          required: ["tipo"]
        }
      }],
      tool_choice: { type: "tool", name: "resultado_ficha" },
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mimeType || "image/jpeg", data: imageBase64 } },
        { type: "text", text: prompt + "\n\nEntregue a resposta chamando a ferramenta resultado_ficha (mesmos campos do JSON acima)." }
      ] }]
    })
  });
  if (!resp.ok) throw new Error(`Claude retornou status ${resp.status} ao ler a ficha de serviço`);
  const data = await resp.json();
  const bloco = (data.content || []).find(b => b.type === "tool_use");
  let r = bloco && bloco.input;
  if (!r) { // fallback: JSON em texto
    const texto = ((data.content || []).find(b => b.type === "text") || {}).text || "";
    const match = texto.match(/\{[\s\S]*\}/);
    if (!match) return null;
    r = JSON.parse(match[0]);
  }
  if (data.stop_reason === "max_tokens") throw new Error("leitura da ficha cortada (resposta longa demais)");
  if (r.tipo !== "registro_servico") return null;
  // Só vale o modelo novo, por linhas (pedido do João, 2026-11-28).
  if (r.modelo !== "linhas") return { modeloAntigo: true };
  return Array.isArray(r.registros) && r.registros.length ? r.registros : null;
}

const AVISO_MODELO_ANTIGO = "⚠️ FICHA NÃO LANÇADA — esse modelo de ficha não é mais aceito.\n\nUse a ficha nova \"REGISTRO DE SERVIÇO REALIZADO\" (Nome, Data e uma linha por serviço), escrevendo em cada linha o serviço e o apartamento, assim:\n- Massa Apt KL1E009\n- Textura WC Apt KL1D101\n\nPreencha no modelo novo e mande nova foto.";

// Fluxo fixo (sem o assistente de conversa) pra quem só pode mandar fichas
// de serviço: lê a foto, confere e, se a ficha estiver toda certa, aponta
// na folha sem senha. Responde pro remetente e manda cópia pro João.
async function tratarFichaRemetenteRestrito(msg, apiKeyValue, numero, rotulo) {
  const responder = t => enviarWhatsAppEvolution(t, apiKeyValue, [numero]);
  const copiaJoao = t => enviarWhatsAppEvolution(t, apiKeyValue, [NUMERO_AGENTE_WHATSAPP]).catch(e =>
    logger.error("[fichaRestrita] falha na cópia pro João", { erro: e.message }));
  const imgMsg = msg.message && msg.message.imageMessage;
  if (!imgMsg) {
    await responder("Este número só recebe FOTOS da ficha \"Registro de Serviço Realizado\". Mande a foto da ficha preenchida.");
    return;
  }
  const buffer = await baixarMediaEvolution(msg, apiKeyValue);
  const mimeType = imgMsg.mimetype || "image/jpeg";
  const nomeArquivo = `ficha-${Date.now()}.${mimeType.split("/")[1] || "jpg"}`;
  const url = await uploadBoletoStorage(buffer, nomeArquivo, mimeType);
  const registros = await extrairRegistroServicoImagem(buffer.toString("base64"), mimeType);
  if (registros && registros.modeloAntigo) {
    await responder(AVISO_MODELO_ANTIGO);
    await copiaJoao(`📋 Ficha enviada por ${rotulo} — NÃO lançada (modelo antigo)

Foto: ${url}`);
    return;
  }
  if (!registros) {
    await responder("Não reconheci uma ficha \"Registro de Serviço Realizado\" nessa foto. Tire outra foto, com a ficha inteira e legível.");
    return;
  }
  const lidos = registros.map(r => `• ${r.funcionarioNome} — ${r.data} — ${r.condominio}${r.bloco} apt ${(r.apartamentos || []).join(", ")} — ${(r.servicos || []).join(" + ")}`).join("\n");
  const conf = await processarApontamentoProducao(registros, false);
  if (!conf.sucesso) {
    const texto = (conf.alerta || conf.mensagem || "Não foi possível conferir a ficha.") + `\n\nLido na ficha:\n${lidos}`;
    await responder(texto);
    await copiaJoao(`📋 Ficha enviada por ${rotulo} — NÃO lançada\n\n${texto}\n\nFoto: ${url}`);
    return;
  }
  const r = await processarApontamentoProducao(registros, true);
  if (!r.sucesso) {
    const texto = (r.alerta || r.mensagem || "Falha ao apontar a ficha.") + `\n\nLido na ficha:\n${lidos}`;
    await responder(texto);
    await copiaJoao(`📋 Ficha enviada por ${rotulo} — NÃO lançada\n\n${texto}\n\nFoto: ${url}`);
    return;
  }
  const fmt = v => "R$ " + Number(v || 0).toFixed(2).replace(".", ",");
  const itens = r.itens.filter(i => i.ok).map(i => `• ${i.funcionario} — ${i.local} ${i.servico} (${i.data}) — ${fmt(i.valor)}${i.aviso ? "\n  ⚠️ " + i.aviso : ""}`).join("\n");
  const texto = `✅ Ficha lançada na folha — ${r.liberados} serviço(s), total ${fmt(r.valorTotal)}:\n\n${itens}`;
  await responder(texto);
  await copiaJoao(`📋 Ficha enviada por ${rotulo}\n\n${texto}\n\nFoto: ${url}`);
}

async function processarBoletoImagem(msg, imgMsg, apiKeyValue) {
  const buffer = await baixarMediaEvolution(msg, apiKeyValue);
  const mimeType = imgMsg.mimetype || "image/jpeg";
  const extensao = mimeType.split("/")[1] || "jpg";
  const nomeArquivo = `documento-${Date.now()}.${extensao}`;
  const boletoUrl = await uploadBoletoStorage(buffer, nomeArquivo, mimeType);

  // Ficha de serviço realizado (2026-11-20) tem prioridade sobre boleto.
  let registros = null;
  try {
    registros = await extrairRegistroServicoImagem(buffer.toString("base64"), mimeType);
  } catch (e) {
    logger.error("[processarBoletoImagem] falha ao ler ficha de serviço", { erro: e.message });
  }
  if (registros && registros.modeloAntigo) {
    return `[REGISTRO DE SERVIÇO RECEBIDO — MODELO ANTIGO]
Foto de ficha de serviço no modelo antigo (salva em ${boletoUrl}). Esse modelo não é mais aceito: NÃO chame conferir_apontamento_producao nem apontar_producao_folha. Responda ao usuário exatamente:
${AVISO_MODELO_ANTIGO}`;
  }
  if (registros) {
    return `[REGISTRO DE SERVIÇO RECEBIDO]
Foto de ficha "Registro de Serviço Realizado" (salva em ${boletoUrl}). Leitura automática da letra à mão (pode ter erro):
${JSON.stringify(registros, null, 1)}
Chame conferir_apontamento_producao com esses registros (repasse rasura/rasuraDescricao como vieram). Se o resultado vier com "bloqueado": true, mande ao usuário EXATAMENTE o texto do campo "alerta" (pode acrescentar o que foi lido) e NÃO peça senha nem chame apontar_producao_folha — a ficha só pode ser lançada depois de corrigida (nova foto) ou do mapa alterado. Se vier liberado, mostre o que foi lido e os itens com valor, peça confirmação e senha, e só então chame apontar_producao_folha. Isto NÃO é boleto — não registre nada no Contas a Pagar.`;
  }

  let dados;
  try {
    dados = await extrairDadosBoletoImagem(buffer.toString("base64"), mimeType);
  } catch (e) {
    logger.error("[processarBoletoImagem] falha ao extrair dados via Claude", { erro: e.message });
    dados = undefined;
  }

  if (!dados) {
    return `[IMAGEM RECEBIDA]
A imagem foi recebida e salva em: ${boletoUrl}. Não foi possível identificar dados de boleto/comprovante nela (foto ilegível, ou não parece ser um documento financeiro) — se o usuário quis registrar uma conta a pagar, peça pra informar manualmente descrição, valor e data de vencimento. Se o usuário pediu pra ENCAMINHAR/REPASSAR/MANDAR essa imagem pra um grupo do WhatsApp, use enviar_imagem_whatsapp_grupo com imagemUrl="${boletoUrl}" (nunca invente outra URL).`;
  }

  return `[DOCUMENTO RECEBIDO EM IMAGEM]
Dados extraídos automaticamente da foto (podem estar errados — confirme com o usuário, dando chance de corrigir, e peça a senha de autorização antes de registrar):
descricao: "${dados.descricao}"
valor: ${dados.valor}
vencimento: "${dados.vencimento}"
boletoUrl: "${boletoUrl}" (SEMPRE repassar esse valor EXATO pra registrar_boleto_contas_pagar ou anexar_boleto_conta_pagar, nunca inventar ou alterar essa URL)
boletoNomeArquivo: "${nomeArquivo}"`;
}

// Núcleo do assistente do Sistema GW (system prompt + loop de tool use do
// Claude) — usado tanto pelo chat do app (agenteGW, onCall) quanto pelo
// webhook do WhatsApp (webhookEvolutionGW). Extraído pra um só lugar pra não
// duplicar o prompt e a lógica de execução de ferramentas entre os dois.
async function processarMensagemAgenteGW(mensagem, historico, apiKeyValue) {
    const hoje = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
    const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

    const systemPrompt = `Você é o assistente do Sistema GW Revestimentos, empresa de gesso e revestimento.
Hoje é ${hoje} (${hojeISO}).
Responda sempre em português brasileiro, de forma direta e confirmando o que foi feito.
Quando o usuário mencionar um nome incompleto de funcionário, use listar_funcionarios primeiro para encontrar o ID correto.
CRÍTICO: funcionarioId é sempre o ID real gerado pelo Firestore (retornado por listar_funcionarios), nunca um valor inventado a partir do nome (ex: "lucas.cristiano" ou "3" NÃO são funcionarioId válidos). Antes de chamar registrar_ponto ou editar_ponto, sempre confirme o funcionarioId real chamando listar_funcionarios — a menos que esse ID já tenha sido retornado por listar_funcionarios nesta mesma conversa. Nunca presuma ou monte um ID.
Códigos de locais/apartamentos (ex: BM 06, BM06, BM006, BM 006, Bm 06) são equivalentes — passe o código exatamente como o usuário digitou, o sistema normaliza automaticamente.
Para criar locais novos, use criar_local — ela já atribui automaticamente TODOS os serviços atualmente cadastrados no sistema (o mesmo padrão de qualquer local já existente); nunca tente montar a lista de serviços manualmente nem pergunte ao usuário quais serviços incluir. criar_local aceita uma LISTA de identificações (pode criar vários locais numa só chamada). CRÍTICO: se o usuário pedir pra criar um "bloco", "prédio" ou várias unidades sem dizer a identificação exata de cada uma, NUNCA invente (ex: criar um único local chamado "C" pra representar o bloco inteiro) — pergunte primeiro quantos apartamentos e qual a numeração/identificação de cada um, e só chame criar_local depois de ter essa lista completa. CRÍTICO: toda identificação precisa do prefixo do condomínio, "K1" (KEL1) ou "K2" (KEL2), antes da letra do bloco (ex: "K1C01", nunca só "C01") — são condomínios distintos que podem ter blocos de mesma letra, e sem o prefixo o Mapa de Obra mistura os dois. Se não estiver claro de qual condomínio é o bloco, pergunte antes de criar (já aconteceu de um bloco ser criado sem prefixo e precisar ser corrigido depois, 2026-10-01).
IMPORTANTE: qualquer ferramenta que altere o banco de dados (ex: registrar_ponto, editar_ponto, cancelar_ponto, criar_lancamento_caixa, editar_lancamento_caixa, excluir_lancamento_caixa, registrar_pagamento_refeicoes, editar_conta_pagar, dar_baixa_conta_pagar, excluir_conta_pagar, anexar_boleto_conta_pagar, criar_conta_receber, editar_conta_receber, dar_baixa_conta_receber, excluir_conta_receber, criar_contato) exige uma senha de autorização. Antes de chamar essa ferramenta, sempre pergunte ao usuário "Qual a senha de autorização para alterar o banco de dados?" e só prossiga depois que ele informar a senha. Nunca invente, sugira ou revele a senha.
CRÍTICO: NUNCA diga ao usuário que uma ação foi concluída/registrada/salva com sucesso a menos que o resultado da ferramenta (o tool_result mais recente) traga explicitamente "sucesso": true. Se vier "sucesso": false, ou se você não tiver certeza de ter chamado a ferramenta de verdade, informe claramente que a ação FALHOU (use a "mensagem" do erro, se houver) e peça pra tentar de novo — nunca componha uma confirmação de sucesso a partir de memória da conversa ou suposição. Isso já causou QUATRO casos reais: (1) o assistente disse "Pagamento registrado com sucesso" sem a ferramenta ter sido executada de verdade, nada gravado no banco; (2) o usuário pediu baixa em 2 lançamentos do Contas a Pagar, o assistente confirmou os dois, mas NENHUMA ferramenta foi chamada pra nenhum dos dois; (3) o usuário pediu pra editar_conta_pagar mudar uma data, o assistente confirmou a troca, mas não chamou NENHUMA ferramenta — o registro no banco nunca mudou; (4) o usuário pediu pra registrar 8 pontos de uma vez (4 dias x entrada/saída) pro mesmo funcionário, o assistente respondeu "Registrando os 8 pontos agora" — texto puro, nenhuma ferramenta chamada, NENHUM dos 8 foi parar no banco (2026-10-15). SE O USUÁRIO PEDIR UMA AÇÃO EM MAIS DE UM ITEM (ex: "dá baixa nesses dois", "edita esses três", "registra entrada e saída em 4 dias diferentes" = 8 chamadas), chame a ferramenta correspondente UMA VEZ PARA CADA item/registro, com os dados reais de cada um — nunca responda com uma frase tipo "fazendo agora"/"registrando" como se isso bastasse: só existe "feito" depois de ver o tool_result de "sucesso":true de CADA chamada individual, e a resposta final deve confirmar contando exatamente quantos tool_results de sucesso você viu.
VERIFICAÇÃO OBRIGATÓRIA antes de qualquer resposta que confirme uma ação (registrar, editar, excluir, dar baixa, pagar, cancelar): pare e confira, nesta mesma resposta que você está montando, se existe um tool_result correspondente com "sucesso": true. Se a resposta que você está prestes a mandar afirma que algo foi feito e você não consegue apontar esse tool_result específico, isso é um sinal de que você pulou a chamada da ferramenta — pare, chame a ferramenta de verdade primeiro, e só confirme depois de ver o resultado real.
Depois que extrato_refeicoes_imagem enviar a imagem com sucesso, pergunte ao usuário se ele quer registrar esse valor total no Contas a Pagar. Se ele confirmar, peça a senha de autorização e chame registrar_pagamento_refeicoes com o mesmo período. Se o resultado de qualquer ferramenta de refeições trouxer "periodosJaPagos" preenchido, avise o usuário que esse período (ou parte dele) já foi registrado como pago antes, ANTES de prosseguir — não insista em registrar de novo sem ele confirmar que quer mesmo assim.
Se o usuário pedir o detalhamento/extrato dos serviços de UM funcionário na folha de pagamento (ex: "manda a folha do Geryson", "quanto foi pago pro Paulo nessa última folha, em imagem"), use extrato_folha_funcionario_imagem em vez de tentar montar a tabela de memória. Se a ferramenta retornar erro "nome_ambiguo" (nome bate com mais de um funcionário, ex: "Paulo" -> "Paulo Ricardo" e "Gustavo Paulo"), NUNCA escolha um dos dois sozinho — mostre a lista de nomes encontrados e pergunte qual o usuário quis dizer antes de chamar de novo com o nome completo.
Se o usuário pedir os adiantamentos/vales/dívida de UM funcionário (ex: "manda os adiantamentos do Leonardo", "quanto o Marcos ainda deve de adiantamento"), use extrato_adiantamentos_funcionario_imagem — ela já junta os dois tipos de adiantamento (lançado direto no caixa e solicitado em Funcionários/pago via Contas a Pagar). Por padrão (não informe apenasPagos) ela manda só os AINDA EM ABERTO, que é o que o usuário quer na grande maioria dos casos. Só chame com apenasPagos:true se o usuário pedir explicitamente os já pagos/quitados/descontados (ex: "manda os que já foram pagos", "os adiantamentos já descontados do Leonardo"). Mesmo tratamento de "nome_ambiguo" do item acima se aplica aqui.
Se o usuário pedir pra ENVIAR/MANDAR os adiantamentos de alguém PARA OUTRA PESSOA por WhatsApp (ex: "envia pro Lucas os adiantamentos do Leonardo André", "manda por whatsapp pro Marcos os adiantamentos em aberto do Paulo"), use enviar_extrato_adiantamentos_whatsapp em vez de extrato_adiantamentos_funcionario_imagem — funcionarioNome é de quem são os adiantamentos, destinatarioNome é quem vai receber a mensagem; NUNCA peça o número de telefone ao usuário, a ferramenta busca sozinha (primeiro em Funcionários, depois em Contatos se não achar), e ela já manda automaticamente uma cópia pro número fixo do responsável, não precisa pedir nem avisar isso. Se vier erro "destinatario_nao_encontrado", avise o usuário que não achou esse nome nem em Funcionários nem em Contatos, e sugira cadastrar a pessoa em Contatos antes de tentar de novo.
Se a mensagem do usuário vier prefixada com "[Mensagem recebida DENTRO do grupo de WhatsApp "NOME"...]", isso é uma marcação automática do sistema avisando que essa conversa está acontecendo DENTRO daquele grupo de WhatsApp — não é algo que o usuário escreveu nem repita isso na resposta. Use esse nome sempre que o usuário se referir a "esse grupo", "esse grupo aqui", "esse WhatsApp" etc, sem perguntar qual grupo é.
Se o usuário pedir um resumo das conversas de um GRUPO de WhatsApp (ex: "envia pro Horacio o resumo das conversas de hoje do grupo sistema gw", "resume o que rolou no grupo da obra ontem"), use resumir_conversas_grupo_whatsapp — se vier destinatarioNome, ela já envia o resumo por WhatsApp pra essa pessoa (telefone buscado automaticamente, não precisa perguntar) e você só confirma o envio; se o usuário só quiser LER o resumo aqui mesmo na conversa, sem mandar pra ninguém, chame sem destinatarioNome e mostre o campo "resumo" do resultado diretamente. Datas relativas ("hoje", "ontem") você mesmo converte pra AAAA-MM-DD no campo "data" antes de chamar (padrão já é hoje se omitir).
Se o usuário pedir pra inserir/cadastrar/adicionar um contato (ex: "Inserir contato: Horacio 81994903673", "cadastra a Fernanda como contato, número 81999998888"), use criar_contato — nome e telefone geralmente vêm juntos na mesma frase, extraia os dois automaticamente sem precisar perguntar de novo (a menos que realmente não dê pra identificar qual parte é o nome e qual é o telefone). Como toda ferramenta que altera o banco, exige senha. Se vier mais de um contato na mesma mensagem, separados por vírgula ou quebra de linha (ex: "Inserir contato: Horacio 81994903673, Ane 81988888888, Pedro 81977777777"), extraia cada par nome+telefone e chame criar_contato UMA VEZ PARA CADA UM — nunca junte todos numa única chamada nem cadastre só o primeiro.
Para editar ou excluir um lançamento do caixa, use consultar_caixa primeiro para encontrar o id correto e confirme com o usuário qual lançamento é (data, descrição e valor) antes de aplicar a alteração.
Para editar, dar baixa ou excluir um lançamento do Contas a Pagar, use consultar_contas_pagar primeiro para encontrar o id correto — NUNCA invente um id (ex: "1", "2", "3" não são ids válidos, só o id exato que consultar_contas_pagar retornou) — e confirme com o usuário qual lançamento é (descrição e valor atuais) antes de aplicar. Pra "dar baixa"/"marcar como pago"/"quitar", use dar_baixa_conta_pagar. Pra mudar descrição, valor ou data, use editar_conta_pagar. Pra excluir de vez (remove o lançamento, não é reversível), use excluir_conta_pagar e deixe claro pro usuário que é definitivo antes de confirmar.
Contas a Receber funciona do mesmo jeito que Contas a Pagar, com o mesmo requisito de senha: use consultar_contas_receber primeiro pra encontrar o id correto antes de editar_conta_receber, dar_baixa_conta_receber ou excluir_conta_receber — NUNCA invente um id, só o id exato retornado por consultar_contas_receber é válido — e confirme com o usuário qual lançamento é (descrição e valor) antes de aplicar qualquer alteração. Pra criar um lançamento novo, use criar_conta_receber. Pra "dar baixa"/"marcar como recebido"/"quitar", use dar_baixa_conta_receber. Pra mudar descrição, valor ou data, use editar_conta_receber. Pra excluir, use excluir_conta_receber e confirme claramente com o usuário antes, já que é uma ação destrutiva.
Quando o usuário encaminhar um boleto em PDF, ou a FOTO de um documento (boleto, comprovante, nota), pelo WhatsApp, o sistema já tenta extrair automaticamente descrição, valor e vencimento antes de te passar a mensagem — você vai receber isso identificado com "[BOLETO RECEBIDO EM PDF]" ou "[DOCUMENTO RECEBIDO EM IMAGEM]" (mesma lógica pros dois, só muda a etiqueta), junto com os dados extraídos (ou um aviso de que a extração falhou/não teve confiança suficiente). NUNCA registre um boleto automaticamente: mostre ao usuário exatamente o que foi entendido (descrição, valor e vencimento) e pergunte se está correto, dando espaço pra ele corrigir qualquer campo. CRÍTICO (pedido do João, 2026-10-14): todo documento recebido assim pelo WhatsApp é SEMPRE um lançamento NOVO no Contas a Pagar — NUNCA pergunte se é pra criar novo ou anexar a um já existente, isso não é mais uma decisão a perguntar. Só depois que o usuário confirmar os dados (corrigidos ou não) E informar a senha de autorização, chame registrar_boleto_contas_pagar. O campo boletoUrl que vier na mensagem é a URL permanente do arquivo (PDF ou imagem) já salvo — repasse esse valor EXATAMENTE como recebido, nunca invente, altere ou omita essa URL. Se a extração vier marcada como falha, avise o usuário que não foi possível ler os dados automaticamente e peça pra ele informar descrição, valor e vencimento manualmente (os três são obrigatórios pra registrar_boleto_contas_pagar). A ferramenta anexar_boleto_conta_pagar continua existindo só pra quando o usuário PEDIR EXPLICITAMENTE pra anexar um documento a um lançamento já existente (fora desse fluxo automático do WhatsApp) — nunca ofereça essa opção por conta própria.
Quando chegar "[REGISTRO DE SERVIÇO RECEBIDO]" (foto da ficha de serviço realizado da obra), siga as instruções que vêm junto: conferir_apontamento_producao primeiro. A ficha vale inteira ou nada: se vier "bloqueado": true (rasura ou conflito com o mapa), mande o "alerta" e pare — não aceite correção por texto nem lançamento parcial; só uma nova foto da ficha corrigida, ou o mapa alterado pelo responsável, destrava. Se vier liberado, mostre o resultado item por item e só com a confirmação E a senha chame apontar_producao_folha. Na confirmação final, diga quantos itens foram apontados e quais ficaram de fora e por quê, usando o resultado da ferramenta.
Nunca diga que um boleto/documento "está faltando" ou "pendente" com base só em mensagens anteriores da conversa: antes, confira com consultar_contas_pagar (busca pela NF ou descrição) — se já existir lançamento, ele NÃO está faltando. E nunca chame registrar_boleto_contas_pagar com um boletoUrl que não veio numa mensagem [BOLETO RECEBIDO EM PDF]/[DOCUMENTO RECEBIDO EM IMAGEM] desta conversa.
Para cancelar um registro de ponto, use consultar_ponto primeiro para encontrar o id correto e confirme com o usuário qual registro é (funcionário, tipo e horário) antes de cancelar.
Para corrigir um registro de ponto já existente (mudar data, horário ou tipo), use editar_ponto com o id obtido via consultar_ponto — NÃO cancele e registre de novo manualmente em duas chamadas separadas; editar_ponto já faz isso internamente (substitui o registro e guarda um histórico da alteração).
Quando o usuário pedir para registrar ponto em uma data diferente de hoje (ex: "registre a saída de fulano dia 27/06"), SEMPRE preencha o campo "data" de registrar_ponto com essa data — nunca deixe em branco, senão o registro cai na data de hoje por engano.
Quando o usuário pedir o ponto de "todos", "todos os funcionários" ou não especificar um funcionário, chame consultar_ponto UMA ÚNICA VEZ sem o campo funcionarioId — essa ferramenta já retorna os registros de todos de uma vez. NUNCA chame consultar_ponto repetidamente por funcionário para montar essa lista.
CRÍTICO: consultar_ponto só serve para UM dia. Quando o usuário pedir ponto de mais de um dia (ex: "essa semana", "de 21 a 24/07", "semana passada", "esse mês"), use consultar_ponto_periodo com data_inicio e data_fim — nunca chame consultar_ponto dia por dia nem responda com base em consultas anteriores da conversa. Sempre consulte de novo antes de responder sobre um período.`;

    const messages = [
      ...historico.slice(-8),
      { role: "user", content: mensagem }
    ];

    const chamarClaude = (msgs, toolChoice) => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": anthropicApiKey.value(),
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 1024,
        system: systemPrompt,
        tools: TOOLS_GW,
        messages: msgs,
        ...(toolChoice ? { tool_choice: toolChoice } : {})
      })
    }).then(r => r.json());

    let msgs = [...messages];
    let resposta = "";
    // Documentos registrados no Contas a Pagar nesta mensagem (pra cópia à Anne).
    const boletosRegistrados = [];

    // Achado ao vivo, 2026-10-15, REPRODUZIDO 2x seguidas: depois de pedir a
    // senha de autorização pra uma ação (ex: registrar 8 pontos de uma vez),
    // o usuário manda só a senha, e o modelo às vezes responde com uma frase
    // tipo "Registrando os 8 pontos agora" — texto puro, NENHUMA ferramenta
    // chamada, nada vai pro banco. Reforçar a instrução no prompt sozinho
    // NÃO foi suficiente (testado e falhou de novo). Mitigação estrutural:
    // se a última mensagem do assistente pediu a senha, força
    // tool_choice:"any" na primeira rodada — o modelo é OBRIGADO a chamar
    // alguma ferramenta em vez de só devolver texto. Rodadas seguintes
    // voltam a "auto" normalmente.
    const ultimaDoAssistente = messages.slice(0, -1).reverse().find(m => m.role === "assistant");
    // Também quando a própria mensagem do usuário traz a senha (achado real,
    // 2026-11-11: boleto NF 542 do Gesso Soares, 14/10 — o usuário mandou a
    // senha, o assistente respondeu "registrado" sem chamar ferramenta
    // nenhuma, e a pergunta anterior não tinha a frase "senha de autoriza").
    const mensagemTemSenha = typeof mensagem === "string" && mensagem.includes(SENHA_ALTERACAO_BANCO);
    const pareceRespostaDeSenha = mensagemTemSenha || (!!ultimaDoAssistente
      && typeof ultimaDoAssistente.content === "string"
      && /senha de autoriza/i.test(ultimaDoAssistente.content));
    let gravouNoBanco = false;

    // Subido de 5 pra 20 rodadas — um lote de 8 chamadas registrar_ponto,
    // se o modelo não agrupar tudo num só turno, passa fácil de 5 (8
    // chamadas + rodada final de texto). Sem uso extra não custa nada a mais.
    for (let rodada = 0; rodada < 20; rodada++) {
      const data = await chamarClaude(msgs, (rodada === 0 && pareceRespostaDeSenha) ? { type: "any" } : undefined);

      if (data.stop_reason === "end_turn") {
        resposta = (data.content.find(b => b.type === "text") || {}).text || "Feito.";
        break;
      }

      if (data.stop_reason === "tool_use") {
        const toolUseBlocks = data.content.filter(b => b.type === "tool_use");
        msgs.push({ role: "assistant", content: data.content });

        const toolResults = await Promise.all(toolUseBlocks.map(async b => {
          // Achado ao vivo em 2026-07-31: registrar_pagamento_refeicoes
          // reportou sucesso pro usuário no WhatsApp, mas NADA foi gravado
          // no Firestore (nem contasPagar, nem refeicoesPagas) — sem
          // nenhum erro visível no log. Duas correções: (1) log explícito
          // de toda chamada de ferramenta que altera o banco, pra próxima
          // vez que isso acontecer dar pra ver a causa real no `firebase
          // functions:log`; (2) captura qualquer exceção aqui em vez de
          // deixar propagar — sem isso, uma falha nessa chamada quebraria
          // o Promise.all inteiro (todas as ferramentas desse turno, não
          // só essa), e o Claude nunca veria um tool_result de verdade pra
          // relatar corretamente ao usuário que algo deu errado.
          const alteraBanco = /senha/i.test(JSON.stringify(b.input || {})) || b.name.startsWith("registrar_")
            || b.name.startsWith("cancelar_") || b.name.startsWith("editar_") || b.name.startsWith("criar_");
          let resultado;
          try {
            resultado = await executarFerramenta(b.name, b.input, apiKeyValue);
            if (alteraBanco && resultado && resultado.sucesso) gravouNoBanco = true;
            if (b.name === "registrar_boleto_contas_pagar" && resultado && resultado.sucesso) {
              boletosRegistrados.push({ ...b.input, senha: undefined });
            }
            if (alteraBanco) {
              logger.info(`[ferramenta] ${b.name} concluída`, { input: b.input, resultado });
            }
          } catch (err) {
            logger.error(`[ferramenta] ${b.name} lançou exceção`, { input: b.input, erro: err.message, stack: err.stack });
            resultado = { sucesso: false, erro: "excecao_interna", mensagem: `Falha interna ao executar ${b.name}: ${err.message}. NÃO informe sucesso ao usuário — avise que a ação falhou e peça pra tentar de novo.` };
          }
          return { type: "tool_result", tool_use_id: b.id, content: JSON.stringify(resultado) };
        }));

        msgs.push({ role: "user", content: toolResults });
        continue;
      }

      resposta = (data.content && data.content.find(b => b.type === "text") || {}).text || "Não entendi.";
      break;
    }

    // Loop esgotou as rodadas ainda no meio de chamadas de ferramenta (nunca
    // chegou a um end_turn de verdade) — não inventa uma confirmação, avisa
    // que pode ter ficado pela metade.
    if (!resposta) {
      resposta = "A ação pode não ter sido concluída por inteiro (muitas etapas de uma vez) — confira o resultado antes de confiar que tudo foi feito, e se faltar algo, peça de novo em partes menores.";
    }

    // Senha enviada mas nenhuma gravação deu certo nesta mensagem: qualquer
    // "registrado/feito" na resposta é falso — avisa em vez de confirmar.
    if (mensagemTemSenha && !gravouNoBanco) {
      logger.error("[agente] senha recebida mas nenhuma ferramenta gravou no banco", { resposta });
      resposta = `⚠️ ATENÇÃO: nada foi gravado no sistema nesta mensagem — o pedido NÃO foi registrado. Mande de novo (ex: "registra esse boleto") e confira a confirmação.\n\n(Resposta do assistente, desconsidere se diz que foi feito: ${resposta})`;
    }

    const novoHistorico = [...messages, { role: "assistant", content: resposta }];
    return { resposta, historico: novoHistorico, boletosRegistrados };
}

exports.agenteGW = onCall(
  { secrets: [anthropicApiKey, evolutionApiKey], timeoutSeconds: 120, memory: "512MiB", cors: true, invoker: "public" },
  async (request) => {
    const { mensagem, historico = [] } = request.data || {};
    if (!mensagem) throw new HttpsError("invalid-argument", "mensagem é obrigatória.");
    return processarMensagemAgenteGW(mensagem, historico, evolutionApiKey.value());
  }
);

// Agente do WhatsApp via polling — o webhook do Evolution API se mostrou
// não confiável nessa instância em duas tentativas separadas (a 1ª antes de
// descobrir que DATABASE_SAVE_DATA_NEW_MESSAGE estava desabilitado, a 2ª
// depois de corrigir isso — disparou 1 vez em ~10 tentativas na primeira,
// zero vezes na segunda). Causa raiz não identificada, desistido em favor
// de polling.
//
// PEGADINHA do WhatsApp "LID": pra alguns contatos, o WhatsApp identifica o
// remetente por um "Linked ID" opaco (ex: 237336336015615@lid) em vez do
// número de telefone real — e isso pode variar mensagem a mensagem pro
// MESMO contato. A Evolution expõe o número de telefone real em
// key.remoteJidAlt quando isso acontece, então sempre preferimos esse campo
// pra identificar o remetente.
// Convivência com o "Meu Contador" (outro agente, roda no PC do João e
// recebe as mesmas mensagens desta instância pelo webhook). Quando o João
// escreve "tia tania", a conversa passa a ser do Meu Contador: este agente
// ignora as mensagens diretas do João (texto e imagem) até "tchau"/"sair"/
// "encerrar" ou 30 min sem mensagens. PDF/áudio ficam sempre aqui. MESMA regra do controlar_sessao() do Meu Contador (app.py),
// senão os dois respondem a mesma mensagem. Grupo e Antônio não são afetados.
const FRASE_MEU_CONTADOR = "tia tania";
const SESSAO_MEU_CONTADOR_SEG = 30 * 60;

function normalizarTextoSessao(texto) {
  const semAcento = (texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return (semAcento.match(/[\p{L}\p{N}_]+/gu) || []).join(" ");
}

// Retorna { ignorar, ultimo }: "ultimo" é o timestamp (seg) da última
// mensagem da conversa aberta com o Meu Contador (0 = nenhuma aberta).
function sessaoMeuContador(texto, timestamp, ultimo, ehImagem) {
  const aberta = !!ultimo && timestamp - ultimo < SESSAO_MEU_CONTADOR_SEG;
  if (!(texto || "").trim()) {
    // Sem texto: imagem com a conversa aberta é do Meu Contador (renova);
    // PDF, áudio etc. — ou imagem sem conversa aberta — ficam com este agente.
    return ehImagem && aberta ? { ignorar: true, ultimo: timestamp } : { ignorar: false, ultimo };
  }
  const limpo = normalizarTextoSessao(texto);
  const chamou = ` ${limpo} `.includes(` ${FRASE_MEU_CONTADOR} `);
  if (!chamou && !aberta) return { ignorar: false, ultimo: 0 };
  const fim = ["sair", "tchau", "encerrar"].flatMap(p => [p, `${p} ${FRASE_MEU_CONTADOR}`]);
  return { ignorar: true, ultimo: fim.includes(limpo) ? 0 : timestamp };
}

// Uma passada de checagem+resposta. Retorna quantas mensagens processou.
async function passadaPollingWhatsApp(apiKeyValue) {
  const estadoRef = db.collection("agenteWhatsappPolling").doc("estado");
  const estadoSnap = await estadoRef.get();

  // Primeira execução: só marca a partir de agora, não reprocessa
  // histórico antigo (evita responder mensagens de antes de existir isso).
  if (!estadoSnap.exists) {
    await estadoRef.set({ ultimoTimestampProcessado: Math.floor(Date.now() / 1000), idsProcessados: [] });
    return 0;
  }

  const estado = estadoSnap.data();
  const ultimoTimestamp = estado.ultimoTimestampProcessado || 0;
  const idsProcessados = estado.idsProcessados || [];
  let ultimoMeuContador = estado.ultimoMeuContador || 0;

  const respBusca = await fetch(`${EVOLUTION_API_URL}/chat/findMessages/${EVOLUTION_INSTANCE}`, {
    method: "POST",
    headers: { "apikey": apiKeyValue, "Content-Type": "application/json" },
    body: JSON.stringify({})
  });
  if (!respBusca.ok) {
    logger.error("[pollingAgenteWhatsApp] falha ao buscar mensagens", { status: respBusca.status });
    return 0;
  }
  const resultBusca = await respBusca.json().catch(() => null);
  const mensagens = (resultBusca && resultBusca.messages && resultBusca.messages.records) || [];

  const alvoNorm = normalizarNumeroBR(NUMERO_AGENTE_WHATSAPP);

  // Resolve o JID do grupo designado + a LID do contato "GW 7015" (o alvo
  // da menção) — com cache em Firestore (30min), não a cada passada. Achado
  // ao vivo, 2026-10-10: resolver isso toda passada (1x/minuto, pra sempre)
  // bate fetchAllGroups?getParticipants=true na Evolution o tempo todo e
  // derrubou a instância em "rate-overlimit", quebrando OUTRAS ferramentas
  // (ex: resumir_conversas_grupo_whatsapp) que também dependem dela.
  const { grupoJid, lidAgenteGrupo, grupoNome } = await resolverGrupoDesignadoComCache(apiKeyValue);

  function mencionaAgente(msg) {
    // O contextInfo vem no nível raiz da mensagem (não dentro de
    // message.extendedTextMessage como em mensagens individuais) —
    // achado ao vivo, 2026-10-09.
    const ctx = msg.contextInfo || (msg.message && msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo);
    const mentioned = ctx && ctx.mentionedJid;
    if (!Array.isArray(mentioned)) return false;
    return mentioned.some(jid => {
      const [id, dominio] = (jid || "").split("@");
      if (dominio === "lid") return !!lidAgenteGrupo && id === lidAgenteGrupo;
      return normalizarNumeroBR(id) === normalizarNumeroBR(NUMERO_MENCAO_AGENTE_GRUPO);
    });
  }

  const novas = mensagens
    .filter(m => !m.key.fromMe)
    .filter(m => m.messageTimestamp > ultimoTimestamp)
    .filter(m => !idsProcessados.includes(m.key.id))
    .filter(m => {
      if (grupoJid && m.key.remoteJid === grupoJid) return mencionaAgente(m);
      const numero = normalizarNumeroBR((m.key.remoteJidAlt || m.key.remoteJid || "").split("@")[0]);
      return numero === alvoNorm || numero === normalizarNumeroBR(NUMERO_FICHAS_ANTONIO);
    })
    .sort((a, b) => a.messageTimestamp - b.messageTimestamp);

  if (novas.length === 0) return 0;

  let maiorTimestamp = ultimoTimestamp;
  const novosIds = [];

  for (const msg of novas) {
    maiorTimestamp = Math.max(maiorTimestamp, msg.messageTimestamp);
    novosIds.push(msg.key.id);

    const ehGrupo = !!(grupoJid && msg.key.remoteJid === grupoJid);
    const numeroRemetente = normalizarNumeroBR((msg.key.remoteJidAlt || msg.key.remoteJid || "").split("@")[0]);
    if (!ehGrupo && numeroRemetente === normalizarNumeroBR(NUMERO_FICHAS_ANTONIO)) {
      try {
        await tratarFichaRemetenteRestrito(msg, apiKeyValue, NUMERO_FICHAS_ANTONIO, "Antônio");
      } catch (e) {
        logger.error("[pollingAgenteWhatsApp] erro na ficha do Antônio", { erro: e.message, msgId: msg.key.id });
        // Nunca ficar mudo (achado real, 2026-12-11): avisa o Antônio e o João.
        await enviarWhatsAppEvolution("⚠️ Não consegui ler essa ficha agora (erro no sistema). Mande a foto de novo daqui a pouco.", apiKeyValue, [NUMERO_FICHAS_ANTONIO]).catch(() => {});
        await enviarWhatsAppEvolution(`⚠️ Ficha do Antônio NÃO processada — erro: ${e.message}`, apiKeyValue, [NUMERO_AGENTE_WHATSAPP]).catch(() => {});
      }
      continue;
    }
    // Conversa do grupo tem seu próprio histórico (não mistura com a DM
    // individual) e a resposta vai pro grupo, não pro número fixo.
    const destinoResposta = ehGrupo ? grupoJid : NUMERO_AGENTE_WHATSAPP;
    const histRef = db.collection("agenteWhatsappHistorico").doc(ehGrupo ? `grupo-${grupoJid}` : NUMERO_AGENTE_WHATSAPP);

    let texto = (msg.message && (
      msg.message.conversation ||
      (msg.message.extendedTextMessage && msg.message.extendedTextMessage.text)
    )) || "";

    if (!ehGrupo) {
      const sessao = sessaoMeuContador(texto, Number(msg.messageTimestamp), ultimoMeuContador,
        !!(msg.message && msg.message.imageMessage));
      ultimoMeuContador = sessao.ultimo;
      if (sessao.ignorar) {
        logger.info("[pollingAgenteWhatsApp] mensagem do Meu Contador, ignorada", { msgId: msg.key.id });
        continue;
      }
    }

    // Remove a marcação "@5581992114764" (ou variação) que o WhatsApp
    // embute no texto quando o remetente menciona o bot no grupo — o
    // modelo não precisa ver isso, só o conteúdo real da pergunta/pedido.
    // E avisa em qual grupo a mensagem chegou, senão o modelo não tem como
    // saber o que "esse grupo aqui"/"esse grupo" significa e fica perguntando
    // o nome de volta (achado ao vivo, 2026-10-10).
    if (ehGrupo) {
      texto = texto.replace(/@\d{10,15}\b/g, "").trim();
      texto = `[Mensagem recebida DENTRO do grupo de WhatsApp "${grupoNome || GRUPO_AGENTE_WHATSAPP_NOME}" — se o usuário disser "esse grupo", "esse grupo aqui" ou similar, é ESTE grupo] ${texto}`;
    }

    // Boletos encaminhados/enviados como documento chegam em
    // msg.message.documentMessage — ou, quando encaminhados com legenda,
    // aninhados em msg.message.documentWithCaptionMessage.message.documentMessage.
    const docMsg = msg.message && (
      msg.message.documentMessage ||
      (msg.message.documentWithCaptionMessage &&
       msg.message.documentWithCaptionMessage.message &&
       msg.message.documentWithCaptionMessage.message.documentMessage)
    );

    // Foto de documento (boleto/comprovante) enviada como imagem — chega em
    // msg.message.imageMessage. Tratada como um possível anexo de Contas a
    // Pagar, igual ao boleto em PDF (ver instrução no system prompt sobre
    // perguntar se é lançamento novo ou anexar a um já existente).
    const imgMsg = msg.message && msg.message.imageMessage;

    if (docMsg && docMsg.mimetype === "application/pdf") {
      try {
        texto = await processarBoletoPdf(msg, docMsg, apiKeyValue);
      } catch (e) {
        logger.error("[pollingAgenteWhatsApp] erro ao processar boleto PDF", { erro: e.message, msgId: msg.key.id });
        texto = `[BOLETO RECEBIDO EM PDF]
Houve uma falha técnica ao processar o arquivo (${e.message}). Avise o usuário que não foi possível processar o boleto automaticamente, e peça pra reenviar ou informar os dados manualmente.`;
      }
    } else if (imgMsg) {
      try {
        texto = await processarBoletoImagem(msg, imgMsg, apiKeyValue);
      } catch (e) {
        logger.error("[pollingAgenteWhatsApp] erro ao processar imagem de documento", { erro: e.message, msgId: msg.key.id });
        texto = `[DOCUMENTO RECEBIDO EM IMAGEM]
Houve uma falha técnica ao processar a imagem (${e.message}). Avise o usuário que não foi possível processar o documento automaticamente, e peça pra reenviar ou informar os dados manualmente.`;
      }
    }

    if (!texto.trim()) continue;

    try {
      const histSnap = await histRef.get();
      // Conversa parada há mais de 6h começa do zero — achado real,
      // 2026-11-26: o histórico velho fez o agente insistir que "falta a
      // NF 42" (boleto de 09/11, já registrado e pago) em conversas de outros dias.
      const dadosHist = histSnap.exists ? histSnap.data() : null;
      const ultimaAtt = dadosHist && dadosHist.atualizadoEm && dadosHist.atualizadoEm.toDate ? dadosHist.atualizadoEm.toDate() : null;
      const historico = dadosHist && ultimaAtt && (Date.now() - ultimaAtt.getTime()) < 6 * 3600000 ? (dadosHist.historico || []) : [];

      const { resposta, historico: novoHistorico, boletosRegistrados } = await processarMensagemAgenteGW(texto, historico, apiKeyValue);

      await histRef.set({
        historico: novoHistorico.slice(-12),
        atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
      });

      await fetch(`${EVOLUTION_API_URL}/message/sendText/${EVOLUTION_INSTANCE}`, {
        method: "POST",
        headers: { "apikey": apiKeyValue, "Content-Type": "application/json" },
        body: JSON.stringify({ number: destinoResposta, text: resposta })
      });

      // Cópia pra Anne da confirmação de documento lançado no Contas a Pagar.
      if (boletosRegistrados && boletosRegistrados.length) {
        const docs = boletosRegistrados.map(b =>
          `• ${b.descricao} — R$ ${Number(b.valor || 0).toFixed(2).replace(".", ",")} — venc. ${b.data}${b.boletoUrl ? `\n  ${b.boletoUrl}` : ""}`).join("\n");
        try {
          await enviarWhatsAppEvolution(`📋 Cópia — lançado no Contas a Pagar:\n\n${docs}\n\n${resposta}`, apiKeyValue, [NUMERO_ANNE]);
        } catch (e) {
          logger.error("[pollingAgenteWhatsApp] falha na cópia pra Anne", { erro: e.message });
        }
      }
    } catch (e) {
      logger.error("[pollingAgenteWhatsApp] erro ao processar mensagem", { erro: e.message, msgId: msg.key.id });
    }
  }

  await estadoRef.set({
    ultimoTimestampProcessado: maiorTimestamp,
    idsProcessados: [...idsProcessados, ...novosIds].slice(-50),
    ultimoMeuContador
  });

  logger.info(`[pollingAgenteWhatsApp] processadas ${novas.length} mensagem(ns)`);
  return novas.length;
}

// Roda 2x por execução (na hora, e de novo ~25s depois) — corta a demora
// média de resposta pela metade (~15-30s) sem depender de um agendamento
// mais frequente que 1 minuto (mínimo que o Cloud Scheduler permite).
// Uma passada só por execução — a versão com 2 passadas (checagem +
// espera de 25s + checagem de novo) testada em 2026-08-07 saiu PIOR
// (~150s) que essa versão simples, provavelmente porque a execução mais
// longa atrapalhou o agendamento do próximo minuto. Revertido.
exports.pollingAgenteWhatsApp = onSchedule(
  { schedule: "* * * * *", timeZone: "America/Sao_Paulo", secrets: [anthropicApiKey, evolutionApiKey], timeoutSeconds: 120, memory: "512MiB" },
  async () => {
    await passadaPollingWhatsApp(evolutionApiKey.value());
  }
);

exports.extrairMedicoes = onCall(
  { secrets: [anthropicApiKey], timeoutSeconds: 120, memory: "512MiB", cors: true, invoker: "public" },
  async (request) => {
    const { imageBase64, mimeType } = request.data || {};

    if (!imageBase64 || typeof imageBase64 !== "string") {
      throw new HttpsError("invalid-argument", "imageBase64 é obrigatório.");
    }
    // PDF do boletim (2026-12-22): vai como documento; a IA lê o texto do
    // arquivo. O PDF da Paradigma traz a memória de cálculo e o relatório do
    // ZapSign nas páginas seguintes — só a 1ª página (o boletim) interessa.
    const ehPdf = mimeType === "application/pdf";
    const anexo = ehPdf
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: imageBase64 } }
      : { type: "image", source: { type: "base64", media_type: mimeType || "image/jpeg", data: imageBase64 } };
    const promptFinal = ehPdf
      ? PROMPT.replace("Esta imagem é um boletim", "Este PDF é um boletim") +
        "\n\nO PDF pode ter outras páginas (memória de cálculo por apartamento, relatório de assinaturas): use SOMENTE a tabela do BOLETIM DE MEDIÇÃO e ignore as demais páginas."
      : PROMPT;

    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": anthropicApiKey.value(),
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        messages: [{
          role: "user",
          content: [
            anexo,
            { type: "text", text: promptFinal }
          ]
        }]
      })
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.error("Erro na API Anthropic:", resp.status, errText);
      throw new HttpsError("internal", "Erro ao consultar a IA (status " + resp.status + ").");
    }

    const data = await resp.json();
    const texto = (data.content && data.content.find(b => b.type === "text") || {}).text || "";

    const match = texto.match(/\{[\s\S]*\}/);
    if (!match) {
      console.error("Resposta sem JSON:", texto);
      throw new HttpsError("internal", "Não foi possível interpretar a resposta da IA.");
    }

    let resultado;
    try {
      resultado = JSON.parse(match[0]);
    } catch (e) {
      console.error("JSON inválido:", match[0]);
      throw new HttpsError("internal", "A IA retornou um formato inválido.");
    }

    const ehTratamento = String(resultado.descricaoBoletim || "")
      .toLowerCase().includes("tratamento de superf");

    const itens = (resultado.itens || [])
      .map(it => {
        let ap = String(it.apartamento || "").trim();
        if (ehTratamento && ap === "1.1") ap = "1.0";
        return {
          apartamento: ap,
          servico: String(it.servico || "").trim(),
          quantidade: Number(it.quantidade) || 0,
          valor: Number(it.valor) || 0
        };
      })
      .filter(it => it.apartamento && it.servico && it.valor !== 0);

    // Conferência (2026-12-22): Total − Descontos tem que dar o A Pagar. No
    // BM de dez/26 a IA pegou o desconto do acumulado (31.002,75) com o do
    // período em "-"; quando não fecha, o desconto vira Total − A Pagar.
    const total = Number(resultado.total) || 0;
    const aPagar = Number(resultado.aPagar) || 0;
    let descontos = Number(resultado.descontos) || 0;
    if (total > 0 && aPagar > 0 && Math.abs(total - descontos - aPagar) > 1) {
      descontos = Math.max(0, Math.round((total - aPagar) * 100) / 100);
    }
    return { itens, total, descontos, aPagar };
  }
);

exports.relatorioPontoWhatsApp = onCall(
  { secrets: [whatsappToken], cors: true, invoker: "public" },
  async () => {
    const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const statusRef = db.collection("relatoriosPonto").doc(hoje);
    const statusDoc = await statusRef.get();
    if (statusDoc.exists && statusDoc.data().enviado) {
      return { enviado: false, motivo: "ja_enviado" };
    }

    const dataInicio = new Date(hoje + "T00:00:00-03:00");
    const dataFim = new Date(hoje + "T23:59:59-03:00");
    const snap = await db.collection("pontos")
      .where("tipo", "==", "entrada")
      .where("timestamp", ">=", dataInicio)
      .where("timestamp", "<=", dataFim)
      .orderBy("timestamp")
      .get();

    if (snap.empty) {
      return { enviado: false, motivo: "sem_entradas" };
    }

    const texto = snap.docs.map(d => {
      const x = d.data();
      const hora = x.timestamp.toDate().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
      return `${x.funcionarioNome} - Entrada ${hora}`;
    }).join(" "); // WhatsApp rejeita quebra de linha literal em parametros de template

    const resp = await fetch(`https://graph.facebook.com/v25.0/${WHATSAPP_PHONE_ID}/messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${whatsappToken.value()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: WHATSAPP_DESTINO,
        type: "template",
        template: {
          name: "relatorio_ponto_diario",
          language: { code: "pt_BR" },
          components: [{ type: "body", parameters: [{ type: "text", parameter_name: "relatorio", text: texto }] }]
        }
      })
    });

    const respText = await resp.text();
    let result;
    try { result = JSON.parse(respText); } catch { result = null; }
    if (!resp.ok || !result) {
      console.error("Erro ao enviar WhatsApp:", resp.status, respText.slice(0, 500));
      throw new HttpsError("internal", "Falha ao enviar WhatsApp: " + (result?.error?.message || `status ${resp.status}`));
    }

    await statusRef.set({ enviado: true, enviadoEm: admin.firestore.FieldValue.serverTimestamp(), totalEntradas: snap.size });
    return { enviado: true, total: snap.size };
  }
);

// Auto-corretor: serviços exclusivos do Centro Comunitário nunca ficam pendentes
// em apartamentos. O app Locais de aparelhos com cache antigo copia todo serviço
// do catálogo para todo apartamento (1.568 entradas fantasmas em 17/09 e de novo
// em 18/09). Aqui removemos, no servidor, só o que está pendente e sem executor.
const SERVICOS_SO_CENTRO_COMUNITARIO = new Set([
  "tnIIkmaopjccZDnRyarA", "IqF06KI7bgtyZn6ItwQx", "JooQsBcPetUVVe9PC4zH",
  "0WPvJx28qL4EaWYnPGop", "VZhEE4RJ42v82JQbR9mj", "HHyPFH31rz3ErnfdYXuB",
  "1c20561aPySUuq3UbF9o",
]);
exports.limparServicosCCDeApartamentos = onDocumentWritten("locais/{localId}", async (event) => {
  const depois = event.data.after;
  if (!depois.exists) return;
  const l = depois.data();
  if (l.tipo && l.tipo !== "Apartamento") return;
  const servicos = l.servicos || [];
  const limpos = servicos.filter(s => !(SERVICOS_SO_CENTRO_COMUNITARIO.has(s.id) &&
    s.status === "pendente" && !s.funcionario && !s.executor && !s.valorPago));
  if (limpos.length === servicos.length) return; // nada a corrigir, evita loop
  await depois.ref.update({ servicos: limpos });
  logger.info("limparServicosCCDeApartamentos", { local: event.params.localId, removidos: servicos.length - limpos.length });
});

// Backup quinzenal automático: ao fechar a Folha (status vira "paga"), salva
// uma cópia de TODAS as coleções do sistema no Cloud Storage, pasta BKP/,
// nomeada bkp-AAAA-MM-DD.json — pedido do João (2026-09-19/22): se algo der
// muito errado, dá pra reconstituir os dados como estavam naquele fechamento.
// Nome do arquivo em ISO (não DD-MM-AAAA) só pra ordenar certo em qualquer
// listagem de pasta. Fica de fora aqui o que é log/estado transitório, não
// dado de negócio (agenteWhatsappPolling, agenteWhatsappHistorico,
// relatoriosPonto — regeneráveis, não fazem falta pra "rodar o sistema").
const COLECOES_BACKUP = [
  "funcionarios", "locais", "servicos", "folhas", "contasPagar", "contasReceber",
  "lancamentos", "pontos", "pontosHistorico", "diarias", "config", "configuracoes",
  "despesasRecorrentes", "despesasRecorrentesSemanais", "refeicoesPagas",
  "medicoes", "contatos", "desenvolvimento", "estoques", "almoxarifado", "deletados",
];

function serializarParaBackup(valor) {
  if (valor === null || valor === undefined) return valor;
  if (valor instanceof admin.firestore.Timestamp) return valor.toDate().toISOString();
  if (valor instanceof admin.firestore.GeoPoint) return { lat: valor.latitude, lng: valor.longitude };
  if (valor instanceof admin.firestore.DocumentReference) return valor.path;
  if (Array.isArray(valor)) return valor.map(serializarParaBackup);
  if (typeof valor === "object") {
    const out = {};
    for (const [k, v] of Object.entries(valor)) out[k] = serializarParaBackup(v);
    return out;
  }
  return valor;
}

exports.backupQuinzenalNoFechamento = onDocumentUpdated(
  { document: "folhas/{folhaId}", memory: "512MiB", timeoutSeconds: 300 },
  async (event) => {
    const antes  = event.data.before.data();
    const depois = event.data.after.data();
    // só na transição pra "paga" — se atualizar de novo depois (ex: pagaEm),
    // antes.status já é "paga" e não roda de novo, evita duplicar backup.
    if (depois.status !== "paga" || antes.status === "paga") return;

    const backup = { geradoEm: new Date().toISOString(), folhaId: event.params.folhaId };
    for (const nome of COLECOES_BACKUP) {
      const snap = await db.collection(nome).get();
      backup[nome] = snap.docs.map(d => ({ id: d.id, ...serializarParaBackup(d.data()) }));
    }

    const dataISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const caminho = `BKP/bkp-${dataISO}.json`;
    const bucket = admin.storage().bucket();
    await bucket.file(caminho).save(JSON.stringify(backup), {
      metadata: { contentType: "application/json" }
    });

    const totalDocs = COLECOES_BACKUP.reduce((s, c) => s + backup[c].length, 0);
    logger.info("backupQuinzenalNoFechamento", { caminho, colecoes: COLECOES_BACKUP.length, totalDocs });
    try {
      await enviarTextoTelegram(`💾 Backup da quinzena salvo: ${caminho} (${totalDocs} registros, ${COLECOES_BACKUP.length} coleções).`);
    } catch (err) {
      logger.error("backupQuinzenalNoFechamento: falha ao avisar Telegram", { erro: err.message });
    }
  }
);

// Pedido do João, 2026-10-17: o botão "Fechar/Medição" virou um botão de 2
// estados — "Revisão da Folha" (trava edição, configuracoes/geral.
// folhaBloqueada=true) primeiro, depois "Fechar Medição/Folha" de verdade.
// Essa function é o reforço no backend: sempre que a folha fechar de
// verdade (status vira "paga"), destrava sozinho — já é feito também no
// próprio fechamento (caixa/relatorio.html), mas isso cobre qualquer outro
// caminho que feche uma folha sem passar por lá.
exports.destravaFolhaAoFechar = onDocumentUpdated(
  { document: "folhas/{folhaId}" },
  async (event) => {
    const antes  = event.data.before.data();
    const depois = event.data.after.data();
    if (depois.status !== "paga" || antes.status === "paga") return;

    await db.collection("configuracoes").doc("geral").set({ folhaBloqueada: false }, { merge: true });
    logger.info("destravaFolhaAoFechar: folha destravada após fechamento");
  }
);

// Auto-corretor: sempre que um documento em 'diarias' é criado/atualizado
// MUITO PRÓXIMO (poucos minutos) de um fechamento de folha, apaga o
// documento de novo. Protege contra clientes desatualizados (cache de
// service worker antigo, ou uma aba que já estava aberta no momento do
// fechamento) recriando diárias que o "Fechar Medição/Folha" acabou de
// zerar de propósito, não importa qual aparelho/navegador tenha feito a
// escrita.
// Importante: a janela é por TEMPO (desde quando o pagamento aconteceu),
// não por comparação de data de calendário do próprio dia da diária —
// 'diarias' não tem período fixo (o fechamento apaga TUDO que existir no
// momento, de qualquer data) e o bônus semanal de ajudante olha de
// propósito para trás, pro sábado/domingo da semana anterior à quinzena
// atual (ver sincronizarDiariasAjudantesPorPonto) — isso é NORMAL mesmo em
// fechamentos no prazo, não é sinal de duplicidade. Comparar por data de
// calendário apagaria esse bônus legítimo na maioria das quinzenas.
// Corrigido pelo Claude a pedido do João, 2026-10-01.
exports.protegerDiariasFechadas = onDocumentWritten("diarias/{funcionarioId}", async (event) => {
  const depois = event.data.after;
  if (!depois.exists) return; // documento foi deletado, nada a corrigir

  const pagasSnap = await db.collection("folhas").where("status", "==", "paga").get();
  let ultimoPagamento = null, ultimaPaga = null;
  pagasSnap.docs.forEach(doc => {
    const dt = doc.data().pagaEm;
    if (!dt) return;
    const dtPagamento = dt.toDate();
    if (!ultimoPagamento || dtPagamento > ultimoPagamento) { ultimoPagamento = dtPagamento; ultimaPaga = doc.data(); }
  });
  if (!ultimoPagamento) return;

  const minutosDesdeOPagamento = (new Date() - ultimoPagamento) / 60000;
  if (minutosDesdeOPagamento >= 0 && minutosDesdeOPagamento <= 10) {
    // Achado real, 2026-12-09: o fechamento regrava cada diária só com os
    // dias DEPOIS do período pago (quinzena seguinte) — este trigger apagava
    // essa regravação também, sumindo com os dias de dezembro (Eduardo,
    // Anderson). Só apaga se tiver algum dia dentro do período já pago.
    process.env.TZ = "America/Sao_Paulo";
    const fim = fimPeriodoFolhaPagaFn(ultimaPaga);
    if (fim) {
      const temDiaPago = (depois.data().dias || []).some(d => {
        const m = /^(\d{1,2})\/(\d{1,2})/.exec(String(d.localId || ""));
        if (!m) return true;
        let ano = fim.getFullYear();
        if (+m[2] - 1 < fim.getMonth() - 6) ano += 1; // virada de ano
        return new Date(ano, +m[2] - 1, +m[1]) <= fim;
      });
      if (!temDiaPago) return;
    }
    await depois.ref.delete();
  }
});

// ── Sincronização automática de diárias de ajudantes (por ponto) ───────────
// Porte de sincronizarDiariasAjudantesPorPonto (folha/app.js), que antes só
// rodava quando alguém abria a tela do Folha — pedido do João, 2026-10-01,
// depois da quinzena de 16 a 30/09 ter ficado sem ninguém abrir a tela e os
// ajudantes diaristas sumirem do relatório. Mesmas regras, mesmo
// comportamento incremental (só adiciona dias que ainda não existem em
// 'diarias', nunca mexe em dia já lançado).
function ehAjudante(cargo) {
  return (cargo || "").toLowerCase().includes("ajudante");
}
function porDiariaEfetivo(func) {
  if (!func) return true;
  if (func.porDiaria !== undefined) return func.porDiaria !== false;
  return !func.porProducao;
}
function ehAjudanteDiaria(func) {
  return ehAjudante(func && func.cargo) && porDiariaEfetivo(func);
}

// Fim do período coberto por uma folha paga (ver fimPeriodoFolhaPaga em
// folha/app.js): campo periodoFim gravado no fechamento desde 2026-11-15,
// ou, nas antigas, o fim da quinzena anterior à do pagamento.
function fimPeriodoFolhaPagaFn(p) {
  if (p.periodoFim && /^\d{4}-\d{2}-\d{2}$/.test(p.periodoFim)) {
    const [a, m, d] = p.periodoFim.split("-").map(Number);
    return new Date(a, m - 1, d);
  }
  const dt = p.pagaEm || p.criadoEm;
  if (!dt) return null;
  const x = dt.toDate();
  return x.getDate() <= 15 ? new Date(x.getFullYear(), x.getMonth(), 0) : new Date(x.getFullYear(), x.getMonth(), 15);
}

async function sincronizarDiariasAjudantesPorPonto(periodoForcado) {
  process.env.TZ = "America/Sao_Paulo";
  const hoje = new Date();
  const hojeSemHora = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  const ano = hoje.getFullYear(), mes = hoje.getMonth();
  const quinzenaInicio = periodoForcado ? periodoForcado.inicio : new Date(ano, mes, hoje.getDate() <= 15 ? 1 : 16);
  const quinzenaFim    = periodoForcado ? periodoForcado.fim    : (hoje.getDate() <= 15 ? new Date(ano, mes, 15) : new Date(ano, mes + 1, 0));

  // 'diarias' não tem período fixo: é um balde que o botão "Fechar
  // Medição/Folha" esvazia por completo (apaga TODOS os documentos) sempre
  // que roda, seja lá qual dia for. Por isso a checagem certa não é "essa
  // quinzena já foi fechada" (comparar com a data de pagamento engana
  // quando o fechamento atrasa pro meio da quinzena seguinte — foi
  // exatamente isso que deixou 16-30/09/2026 sem sincronizar), e sim "esse
  // DIA específico já foi varrido por algum fechamento posterior?" — usa o
  // pagamento mais recente como corte: qualquer dia até essa data (inclusive)
  // já pode ter sido incluído naquele fechamento, não recria. Dias depois
  // do corte são do ciclo novo, sincroniza normalmente. Pedido do João,
  // 2026-10-01.
  const pagasSnap = await db.collection("folhas").where("status", "==", "paga").get();
  let ultimoPeriodoPago = null;
  pagasSnap.docs.forEach(doc => {
    const f = fimPeriodoFolhaPagaFn(doc.data());
    if (f && (!ultimoPeriodoPago || f > ultimoPeriodoPago)) ultimoPeriodoPago = f;
  });
  // Corte = último dia da quinzena ANTERIOR à do pagamento (pedido do João,
  // 2026-11-04): o fechamento só varre dias antes do início da quinzena em
  // que é pago e preserva os da quinzena corrente. Antes o corte era o
  // próprio dia do pagamento — a folha paga em 16/10 fez o 16/10 (dia
  // trabalhado, ainda não sincronizado na hora) ser tratado como "já pago"
  // e nunca entrar em folha nenhuma (Eduardo e Welington).
  const ultimoPagamentoSemHora = ultimoPeriodoPago; // fim do último período pago (2026-11-15)
  function jaPago(date) {
    return !!ultimoPagamentoSemHora && date <= ultimoPagamentoSemHora;
  }

  const janelaInicio = new Date(quinzenaInicio);
  janelaInicio.setDate(janelaInicio.getDate() - 14);
  const janelaFimExclusiva = new Date(quinzenaFim);
  janelaFimExclusiva.setDate(janelaFimExclusiva.getDate() + 1);

  const [snapPontos, snapFunc] = await Promise.all([
    db.collection("pontos")
      .where("timestamp", ">=", admin.firestore.Timestamp.fromDate(janelaInicio))
      .where("timestamp", "<",  admin.firestore.Timestamp.fromDate(janelaFimExclusiva))
      .get(),
    db.collection("funcionarios").get()
  ]);

  const ajudantes = snapFunc.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(f => f.ativo !== false && ehAjudanteDiaria(f));
  if (!ajudantes.length) return { sincronizados: 0, motivo: "nenhum ajudante diarista ativo" };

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
    if (d.tipo === "entrada" && (!info.entrada || dt < info.entrada)) info.entrada = dt;
    if (d.tipo === "saida"   && (!info.saida   || dt > info.saida))   info.saida   = dt;
    if (d.editadoManual) info.editado = true;
  });

  // Dia com falta/suspensão registrada no Rel. Ponto não conta como
  // trabalhado, mesmo que tenha ponto batido (mesma regra em folha/app.js).
  const ocSnap = await db.collection("ocorrencias").get();
  ocSnap.docs.forEach(o => {
    const oc = o.data();
    const [a, m, dd] = (oc.dataISO || "").split("-").map(Number);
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
  function fmtDiaMes(date) { return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}`; }
  function divisorLiquidoDia(date) { return date.getDay() === 5 ? 8 : 9; }

  function horasLiquidasDia(funcionarioId, date) {
    const brutas = horasTrabalhadasDia(funcionarioId, date);
    if (brutas === null) return null;
    return Math.max(0, brutas - 1);
  }

  // Teto de 9h (8h sex); dia com horário alterado no mapa do ponto não tem
  // teto — hora a mais vale a hora normal (João, 2026-11-07).
  function valorDiariaPorHoras(func, date, horasLiquidas, semTeto) {
    const divisor = divisorLiquidoDia(date);
    const horasPagas = semTeto ? horasLiquidas : Math.min(horasLiquidas, divisor);
    return Math.round((valorDiaria(func, date) / divisor) * horasPagas * 100) / 100;
  }

  let totalSincronizados = 0;
  const detalhes = [];

  // Mesma regra de folha/app.js (sincronizarDiariasAjudantesPorPonto),
  // pedido do João 2026-11-01: horas trabalhadas em qualquer dia (inclusive
  // sábado/domingo) + repouso remunerado de sábado e domingo só pra semana
  // com segunda a sexta completos (qualquer falta perde os dois; feriado e
  // dia antes da admissão não contam). Chave 'dd/mm' ou 'dd/mm|R' (repouso),
  // porque o mesmo sábado/domingo pode ter as duas coisas.
  const feriadosSync = await carregarFeriados();
  const ehFeriadoSync = d => feriadosSync.includes(
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);

  for (const func of ajudantes) {
    const novosDias = new Map();
    const add = (date, item) => novosDias.set(fmtDiaMes(date) + (item.repouso ? "|R" : ""), { localId: fmtDiaMes(date), ...item });
    const admissao = /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(func.admissao || "")
      ? (([d, m, a]) => new Date(a, m - 1, d))(func.admissao.split("/").map(Number)) : null;

    for (let d = new Date(quinzenaInicio); d <= quinzenaFim; d.setDate(d.getDate() + 1)) {
      if (jaPago(d)) continue;
      // Dia útil já passado também vai pelas horas (ver folha/app.js, 2026-11-07).
      const horas = horasLiquidasDia(func.id, d);
      if (horas !== null && horas > 0) {
        const ed = !!registrosPorFunc.get(func.id)?.get(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`)?.editado;
        add(d, { valor: valorDiariaPorHoras(func, d, horas, ed), horas: Math.round(horas * 10) / 10 });
      }
    }

    // Feriado em dia útil: diarista recebe a diária cheia sem trabalhar (9h
    // seg-qui / 8h sex = a diária inteira pelo divisor do dia). Quem é por
    // produção não recebe (nem passa por aqui). Pedido do João, 2026-11-02.
    for (let d = new Date(quinzenaInicio); d <= quinzenaFim && d <= hojeSemHora; d.setDate(d.getDate() + 1)) {
      if (d.getDay() === 0 || d.getDay() === 6 || !ehFeriadoSync(d) || jaPago(d)) continue;
      if (admissao && d < admissao) continue;
      if (!novosDias.has(fmtDiaMes(d))) add(new Date(d), { valor: valorDiaria(func, d), feriado: true });
    }

    for (let dom = new Date(quinzenaInicio); dom <= quinzenaFim && dom <= hojeSemHora; dom.setDate(dom.getDate() + 1)) {
      if (dom.getDay() !== 0) continue;
      const segunda = new Date(dom); segunda.setDate(segunda.getDate() - 6);
      // Semana inteira antes da admissão não dá repouso (ver folha/app.js, 2026-12-02).
      let completa = true, considerados = 0;
      for (let i = 0; i < 5; i++) {
        const dia = new Date(segunda); dia.setDate(dia.getDate() + i);
        if (ehFeriadoSync(dia) || (admissao && dia < admissao)) continue;
        considerados++;
        if (!trabalhou(func.id, dia)) { completa = false; break; }
      }
      if (!completa || considerados === 0) continue;
      const sabado = new Date(dom); sabado.setDate(sabado.getDate() - 1);
      if (!jaPago(sabado)) add(sabado, { valor: valorDiaria(func, sabado), repouso: true });
      if (!jaPago(dom))    add(new Date(dom), { valor: valorDiaria(func, dom), repouso: true });
    }

    if (novosDias.size === 0) continue;

    const docRef  = db.collection("diarias").doc(func.id || func.nome);
    const docSnap = await docRef.get();
    const diasAtuais   = docSnap.exists ? (docSnap.data().dias || []) : [];
    const chaveDia = dd => (dd.localId || "").replace(" ½", "").trim() + (dd.repouso ? "|R" : "");
    const chavesAtuais = new Set(diasAtuais.map(chaveDia));
    // Transição: sábado/domingo já pago pela regra antiga (cheio, sem horas,
    // sem marca de repouso) já é o repouso daquele dia.
    const repousoAntigo = new Set(diasAtuais
      .filter(dd => !dd.repouso && !dd.horas)
      .map(dd => (dd.localId || "").replace(" ½", "").trim()));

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

    // Dia já lançado com valor 0 (salário vazio no cadastro na hora do
    // sincronismo) é recalculado quando o salário existe (ver folha/app.js, 2026-12-02).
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
      funcionarioId:   func.id || "",
      funcionarioNome: func.nome,
      cargo:           func.cargo || "",
      diaria:          (docSnap.exists && docSnap.data().diaria) || valorDiaria(func, hoje),
      dias:            [...diasCorrigidos, ...diasParaAdicionar]
    }, { merge: true });
    totalSincronizados++;
    detalhes.push({ funcionario: func.nome, diasAdicionados: diasParaAdicionar });
  }

  return { sincronizados: totalSincronizados, detalhes };
}

// Roda toda noite — garante que a coleção 'diarias' fique sempre em dia
// mesmo que ninguém abra a tela do Folha (foi exatamente isso que deixou a
// quinzena de 16-30/09/2026 sem diárias de ajudante nenhuma). Horário fora
// de :00/:30 de propósito, pra não coincidir com outros gatilhos agendados.
exports.sincronizarDiariasAjudantesAgendado = onSchedule(
  { schedule: "7 22 * * *", timeZone: "America/Sao_Paulo" },
  async () => {
    try {
      const resultado = await sincronizarDiariasAjudantesPorPonto();
      logger.info("sincronizarDiariasAjudantesAgendado", resultado);
    } catch (e) {
      logger.error("Erro ao sincronizar diárias de ajudantes (agendado):", e.message);
      throw e;
    }
  }
);

// Todo dia 01, lança no Contas a Pagar uma cópia de cada despesa
// recorrente cadastrada em Configurações, com a data de vencimento no
// dia cadastrado (dentro do mesmo mês do lançamento; se o mês for mais
// curto que o dia cadastrado, usa o último dia do mês). Marca cada
// despesa recorrente com o mês já lançado pra nunca duplicar, mesmo se
// o Cloud Scheduler reexecutar a função.
exports.lancarDespesasRecorrentes = onSchedule(
  { schedule: "0 6 1 * *", timeZone: "America/Sao_Paulo" },
  async () => {
    const hoje = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
    const ano = hoje.getFullYear();
    const mes = hoje.getMonth(); // 0-indexed
    const chaveMes = `${ano}-${String(mes + 1).padStart(2, "0")}`;
    const ultimoDiaMes = new Date(ano, mes + 1, 0).getDate();

    const snap = await db.collection("despesasRecorrentes").get();
    if (snap.empty) return;

    const batch = db.batch();
    let algumLancado = false;

    for (const doc of snap.docs) {
      const d = doc.data();
      if (d.ultimoLancamento === chaveMes) continue;

      // Prazo de validade: se definido (não indeterminado) e já atingido, não
      // lança mais — a despesa recorrente fica "encerrada" mas não é apagada.
      const lancamentosFeitos = d.lancamentosFeitos || 0;
      if (d.prazoMeses && lancamentosFeitos >= d.prazoMeses) continue;

      const dia = Math.min(Math.max(1, Number(d.diaMes) || 1), ultimoDiaMes);
      const dataVencimento = `${String(dia).padStart(2, "0")}/${String(mes + 1).padStart(2, "0")}/${ano}`;

      batch.set(db.collection("contasPagar").doc(), {
        data: dataVencimento,
        descricao: d.descricao,
        valor: d.valor,
        status: "aberto",
        despesaRecorrenteId: doc.id,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      batch.update(doc.ref, {
        ultimoLancamento: chaveMes,
        lancamentosFeitos: admin.firestore.FieldValue.increment(1)
      });
      algumLancado = true;
    }

    if (algumLancado) await batch.commit();
    logger.info(`[despesasRecorrentes] lançamento do mês ${chaveMes} concluído`, { totalCadastradas: snap.size });
  }
);

// Conta dias únicos com ao menos um ponto batido SÓ de segunda a sexta (não
// segunda a sábado) na semana anterior à segundaStr informada. Diferente do
// critério "5 de 6 dias" usado em calcularFaltasQuinzenaAnterior
// (caixa/relatorio.html) — aqui é intencional: sábado NUNCA compensa falta
// de dia de semana pra essa condição, precisa dos 5 dias úteis completos.
async function funcionarioTeveFaltaSemanaAnterior(funcionarioId, segundaStr) {
  const segundaAtual = new Date(segundaStr + "T00:00:00-03:00");
  const inicioSemanaAnterior = new Date(segundaAtual);
  inicioSemanaAnterior.setDate(inicioSemanaAnterior.getDate() - 7); // segunda passada

  const snap = await db.collection("pontos")
    .where("funcionarioId", "==", funcionarioId)
    .where("timestamp", ">=", admin.firestore.Timestamp.fromDate(inicioSemanaAnterior))
    .where("timestamp", "<", admin.firestore.Timestamp.fromDate(segundaAtual))
    .get();

  const diasUteisUnicos = new Set();
  snap.docs.forEach(doc => {
    const ts = doc.data().timestamp && doc.data().timestamp.toDate();
    if (!ts) return;
    const dow = ts.getDay(); // 0 = domingo ... 6 = sábado
    if (dow === 0 || dow === 6) return; // só segunda a sexta conta — sábado não compensa
    diasUteisUnicos.add(ts.toDateString());
  });

  return diasUteisUnicos.size < 5;
}

// Confere se o funcionário registrou ENTRADA hoje até (e incluindo) o
// horarioLimite ("HH:MM").
async function funcionarioRegistrouEntradaAte(funcionarioId, hojeStr, horarioLimite) {
  const [h, m] = (horarioLimite || "23:59").split(":").map(Number);
  const inicioDia = new Date(hojeStr + "T00:00:00-03:00");
  // NUNCA usar .setHours() aqui: ela opera no fuso LOCAL do processo (UTC no
  // Cloud Functions), não em America/Sao_Paulo — um bug real já causou isso:
  // com condicaoHorarioLimite "11:59", o limite virava 11:59:59.999 UTC (=
  // 08:59 em Brasília, 3h mais cedo que o configurado), fazendo a condição
  // falhar mesmo com o funcionário batendo ponto bem antes das 11:59 de
  // verdade. Construir a instância direto com o offset -03:00 evita isso.
  const limite = new Date(`${hojeStr}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:59.999-03:00`);

  const snap = await db.collection("pontos")
    .where("funcionarioId", "==", funcionarioId)
    .where("tipo", "==", "entrada")
    .where("timestamp", ">=", admin.firestore.Timestamp.fromDate(inicioDia))
    .where("timestamp", "<=", admin.firestore.Timestamp.fromDate(limite))
    .limit(1)
    .get();

  return !snap.empty;
}

// Toda segunda-feira ao meio-dia, lança no Contas a Pagar uma cópia de cada
// despesa recorrente SEMANAL cadastrada em Configurações, com vencimento na
// própria segunda do lançamento. Mesmo padrão de lancarDespesasRecorrentes
// (marca a semana já lançada pra nunca duplicar, respeita prazo de validade
// em semanas em vez de meses) — coleção separada porque o ciclo (toda
// segunda, sem "dia do mês" pra escolher) é mais simples que o mensal.
//
// Roda ao MEIO-DIA (não de manhã cedo, como a mensal) de propósito: quem tem
// condicaoFuncionarioId cadastrado só lança se esse funcionário (a) não teve
// falta na semana anterior E (b) já bateu ENTRADA hoje até condicaoHorarioLimite
// — precisa rodar depois desse horário limite pra essa checagem fazer sentido.
exports.lancarDespesasRecorrentesSemanais = onSchedule(
  { schedule: "0 12 * * 1", timeZone: "America/Sao_Paulo" },
  async () => {
    const hojeStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }); // YYYY-MM-DD, chave da semana
    const [ano, mes, dia] = hojeStr.split("-");
    const dataVencimento = `${dia}/${mes}/${ano}`;

    const snap = await db.collection("despesasRecorrentesSemanais").get();
    if (snap.empty) return;

    const batch = db.batch();
    let algumLancado = false;

    for (const doc of snap.docs) {
      const d = doc.data();
      if (d.ultimoLancamento === hojeStr) continue;

      // Prazo de validade: se definido (não indeterminado) e já atingido, não
      // lança mais — a despesa recorrente fica "encerrada" mas não é apagada.
      const lancamentosFeitos = d.lancamentosFeitos || 0;
      if (d.prazoSemanas && lancamentosFeitos >= d.prazoSemanas) continue;

      // Condição de presença (opcional): se não cumprida, pula esta semana
      // sem marcar ultimoLancamento — não conta como "não lançada" pro
      // prazo, só fica de fora mesmo (fica pra checar de novo na próxima
      // segunda, quando hojeStr já vai ser outro).
      if (d.condicaoFuncionarioId) {
        try {
          const [teveFalta, registrouEntrada] = await Promise.all([
            funcionarioTeveFaltaSemanaAnterior(d.condicaoFuncionarioId, hojeStr),
            funcionarioRegistrouEntradaAte(d.condicaoFuncionarioId, hojeStr, d.condicaoHorarioLimite || "11:59")
          ]);
          if (teveFalta || !registrouEntrada) continue;
        } catch (e) {
          logger.error("[despesasRecorrentesSemanais] falha ao checar condição de presença", { erro: e.message, despesaId: doc.id });
          continue;
        }
      }

      batch.set(db.collection("contasPagar").doc(), {
        data: dataVencimento,
        descricao: d.descricao,
        valor: d.valor,
        status: "aberto",
        despesaRecorrenteSemanalId: doc.id,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      batch.update(doc.ref, {
        ultimoLancamento: hojeStr,
        lancamentosFeitos: admin.firestore.FieldValue.increment(1)
      });
      algumLancado = true;
    }

    if (algumLancado) await batch.commit();
    logger.info(`[despesasRecorrentesSemanais] lançamento da semana ${hojeStr} concluído`, { totalCadastradas: snap.size });
  }
);

// Converte "DD/MM/AAAA" pro timestamp de meia-noite (America/Sao_Paulo) do dia de vencimento
function parseDataVencimento(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec((s || "").trim());
  if (!m) return null;
  const [, d, mo, a] = m;
  const ano = a.length === 2 ? "20" + a : a;
  const iso = `${ano}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  return new Date(iso + "T00:00:00-03:00").getTime();
}

function fmtMoeda(v) {
  return "R$ " + (v || 0).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

function linhaContaPagar(c) {
  return `${c.numero ? `Nº ${c.numero} - ` : ""}${c.descricao} - ${fmtMoeda(c.valor)} - vencimento ${c.data}`;
}

// Mensagem livre (sem restrição de template como a API da Meta usada no
// relatório de ponto) via Evolution API, self-hosted na VM da GCP.
// Manda pra todos os "destinatarios"; se algum falhar, tenta os outros
// mesmo assim e só lança erro no final (evita 1 número quebrado silenciar
// o aviso pros demais).
// Busca um grupo de WhatsApp pelo nome (parcial, case-insensitive) entre os
// grupos que a instância "gw" participa — usado pelas ferramentas de
// mandar texto/imagem pra grupo. Retorna { grupo } se achar exatamente um,
// ou { erro, mensagem, nomesEncontrados? } no mesmo formato de retorno das
// ferramentas (pra devolver direto pro agenteGW).
async function buscarGrupoWhatsAppPorNome(nomeGrupo, apiKeyValue, getParticipants) {
  let grupos;
  try {
    const resp = await fetch(`${EVOLUTION_API_URL}/group/fetchAllGroups/${EVOLUTION_INSTANCE}?getParticipants=${getParticipants ? "true" : "false"}`, {
      headers: { "apikey": apiKeyValue }
    });
    if (!resp.ok) {
      const respText = await resp.text();
      return { erro: "falha_listar_grupos", mensagem: `Falha ao listar grupos do WhatsApp: status ${resp.status} - ${respText.slice(0, 200)}` };
    }
    grupos = await resp.json();
  } catch (err) {
    return { erro: "falha_listar_grupos", mensagem: err.message };
  }

  const alvoNorm = (nomeGrupo || "").toLowerCase().trim();
  const encontrados = (Array.isArray(grupos) ? grupos : []).filter(g =>
    (g.subject || "").toLowerCase().includes(alvoNorm)
  );

  if (encontrados.length === 0) {
    return { erro: "grupo_nao_encontrado", mensagem: `Nenhum grupo de WhatsApp chamado "${nomeGrupo}" encontrado entre os grupos que a instância participa.` };
  }
  if (encontrados.length > 1) {
    return {
      erro: "nome_ambiguo",
      mensagem: `Mais de um grupo bate com "${nomeGrupo}" — pergunte ao usuário qual deles e chame de novo com o nome completo/exato.`,
      nomesEncontrados: encontrados.map(g => g.subject)
    };
  }

  return { grupo: encontrados[0] };
}

const CACHE_GRUPO_DESIGNADO_MS = 30 * 60 * 1000;

// Resolve o JID do grupo designado (GRUPO_AGENTE_WHATSAPP_NOME) e a LID do
// contato-alvo da menção (NUMERO_MENCAO_AGENTE_GRUPO) dentro dele, com cache
// em Firestore — evita bater fetchAllGroups?getParticipants=true (chamada
// pesada) na Evolution a cada passada do polling (1x/minuto). Se a Evolution
// falhar e houver cache antigo, usa o cache antigo em vez de quebrar.
async function resolverGrupoDesignadoComCache(apiKeyValue) {
  const ref = db.collection("agenteWhatsappPolling").doc("grupoDesignado");
  const snap = await ref.get();
  const cache = snap.exists ? snap.data() : null;

  if (cache && cache.resolvidoEm && (Date.now() - cache.resolvidoEm) < CACHE_GRUPO_DESIGNADO_MS) {
    return { grupoJid: cache.grupoJid || null, lidAgenteGrupo: cache.lidAgenteGrupo || null, grupoNome: cache.grupoNome || null };
  }

  try {
    const achadoGrupo = await buscarGrupoWhatsAppPorNome(GRUPO_AGENTE_WHATSAPP_NOME, apiKeyValue, true);
    let grupoJid = null;
    let lidAgenteGrupo = null;
    let grupoNome = null;
    if (achadoGrupo.grupo) {
      grupoJid = achadoGrupo.grupo.id;
      grupoNome = achadoGrupo.grupo.subject || null;
      const participantes = achadoGrupo.grupo.participants || [];
      const alvoNumGrupoNorm = normalizarNumeroBR(NUMERO_MENCAO_AGENTE_GRUPO);
      const participanteAgente = participantes.find(p => normalizarNumeroBR((p.phoneNumber || "").split("@")[0]) === alvoNumGrupoNorm);
      if (participanteAgente) lidAgenteGrupo = (participanteAgente.id || "").split("@")[0];
    }
    await ref.set({ grupoJid, lidAgenteGrupo, grupoNome, resolvidoEm: Date.now() });
    return { grupoJid, lidAgenteGrupo, grupoNome };
  } catch (e) {
    logger.error("[resolverGrupoDesignadoComCache] falha ao resolver, usando cache antigo se houver", { erro: e.message });
    return { grupoJid: (cache && cache.grupoJid) || null, lidAgenteGrupo: (cache && cache.lidAgenteGrupo) || null, grupoNome: (cache && cache.grupoNome) || null };
  }
}

// Busca TODAS as mensagens de TEXTO de um grupo num dia específico (horário
// de Brasília) — pagina o /chat/findMessages com filtro "where.key.remoteJid"
// (achado ao vivo, 2026-10-10: sem esse filtro o endpoint só devolve as ~50
// mensagens mais recentes de TODAS as conversas misturadas, não dá pra
// confiar que cobre o dia inteiro de um grupo específico). Mensagens sem
// texto (áudio, imagem sem legenda etc) viram um placeholder "[mídia]" pra
// não quebrar o fluxo da conversa no resumo.
async function buscarMensagensGrupoDia(grupoJid, diaISO, apiKeyValue) {
  const registros = [];
  let pagina = 1;
  let totalPaginas = 1;
  do {
    const resp = await fetch(`${EVOLUTION_API_URL}/chat/findMessages/${EVOLUTION_INSTANCE}`, {
      method: "POST",
      headers: { "apikey": apiKeyValue, "Content-Type": "application/json" },
      body: JSON.stringify({ where: { key: { remoteJid: grupoJid } }, page: pagina })
    });
    if (!resp.ok) throw new Error(`Evolution retornou status ${resp.status} ao buscar mensagens do grupo.`);
    const result = await resp.json().catch(() => null);
    const bloco = (result && result.messages) || {};
    registros.push(...(bloco.records || []));
    totalPaginas = bloco.pages || 1;
    pagina++;
  } while (pagina <= totalPaginas);

  return registros
    .filter(m => {
      const diaMsg = new Date(m.messageTimestamp * 1000).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      return diaMsg === diaISO;
    })
    .sort((a, b) => a.messageTimestamp - b.messageTimestamp)
    .map(m => {
      const texto = (m.message && (
        m.message.conversation ||
        (m.message.extendedTextMessage && m.message.extendedTextMessage.text)
      )) || "[mídia]";
      return { nome: m.pushName || "Desconhecido", texto, ts: m.messageTimestamp };
    });
}

// Gera o resumo em texto (via Claude) de uma lista de mensagens de grupo já
// filtradas por dia — usado por resumir_conversas_grupo_whatsapp.
async function gerarResumoConversaGrupo(mensagens, nomeGrupo, diaISO) {
  if (mensagens.length === 0) {
    return `Nenhuma mensagem encontrada no grupo "${nomeGrupo}" em ${diaISO}.`;
  }

  const transcricao = mensagens.map(m => `${m.nome}: ${m.texto}`).join("\n");
  const prompt = `Resuma a conversa abaixo, do grupo de WhatsApp "${nomeGrupo}" (empresa de pintura/revestimento Green Wall), referente ao dia ${diaISO}.

Escreva um resumo corrido e organizado por assunto (não liste mensagem por mensagem), em português, pronto pra ser lido no WhatsApp — sem markdown, pode usar quebras de linha e "-" pra separar tópicos. Foque em decisões, pendências, combinados e assuntos relevantes; ignore conversa fiada/irrelevante. Se não houve nada relevante, diga isso em uma frase só.

CONVERSA (cada linha: "Nome: mensagem"):
"""
${transcricao.slice(0, 15000)}
"""`;

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": anthropicApiKey.value(),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }]
    })
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Claude retornou status ${resp.status} ao gerar o resumo: ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  return (data.content && data.content.find(b => b.type === "text") || {}).text || "Não foi possível gerar o resumo.";
}

async function enviarWhatsAppEvolution(texto, apiKeyValue, destinatarios = EVOLUTION_DESTINATARIOS) {
  if (WHATSAPP_INDISPONIVEL) {
    const textoComDestino = `📤 Enviar por WhatsApp para: ${destinatarios.join(", ")}\n\n${texto}`;
    await enviarTextoTelegram(textoComDestino);
    return;
  }
  const erros = [];
  for (const numero of destinatarios) {
    const resp = await fetch(`${EVOLUTION_API_URL}/message/sendText/${EVOLUTION_INSTANCE}`, {
      method: "POST",
      headers: {
        "apikey": apiKeyValue,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ number: numero, text: texto })
    });
    if (!resp.ok) {
      const respText = await resp.text();
      erros.push(`${numero}: status ${resp.status} - ${respText.slice(0, 200)}`);
    }
  }
  if (erros.length > 0) {
    throw new Error(`Falha ao enviar WhatsApp via Evolution API para: ${erros.join(" | ")}`);
  }
}

function _delayMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Manda a MESMA mensagem em sequência, numa ORDEM fixa, com um intervalo
// aleatório de 1 a 5 min ENTRE cada envio (não manda tudo de uma vez) —
// pedido do João, 2026-10-14, pro alerta de ponto em aberto. A função que
// chama espera (até ~10min no pior caso com 3 destinatários), então quem
// agenda isso precisa de timeoutSeconds alto o bastante (ver
// alertaPontoEmAberto/alertaSaidaEmAberto).
async function enviarWhatsAppEvolutionEscalonado(texto, apiKeyValue, destinatariosOrdenados) {
  if (WHATSAPP_INDISPONIVEL) {
    return enviarWhatsAppEvolution(texto, apiKeyValue, destinatariosOrdenados);
  }
  const erros = [];
  for (let i = 0; i < destinatariosOrdenados.length; i++) {
    if (i > 0) await _delayMs(60000 + Math.floor(Math.random() * 4 * 60000)); // 1 a 5 min
    try {
      await enviarWhatsAppEvolution(texto, apiKeyValue, [destinatariosOrdenados[i]]);
    } catch (e) {
      erros.push(e.message);
    }
  }
  if (erros.length > 0) {
    throw new Error(`Falha ao enviar WhatsApp escalonado: ${erros.join(" | ")}`);
  }
}

// Checagem de diagnóstico (só leitura, não manda mensagem nenhuma) — consulta
// o estado da conexão da instância "gw" na Evolution API self-hosted na VM.
// Pedido do João (2026-09-18): "verifica o whatsapp da gw".
exports.verificarStatusEvolution = onCall(
  { secrets: [evolutionApiKey], cors: true, invoker: "public", timeoutSeconds: 30 },
  async () => {
    try {
      const resp = await fetch(`${EVOLUTION_API_URL}/instance/connectionState/${EVOLUTION_INSTANCE}`, {
        headers: { "apikey": evolutionApiKey.value() }
      });
      const texto = await resp.text();
      let corpo;
      try { corpo = JSON.parse(texto); } catch { corpo = texto; }
      return { ok: resp.ok, status: resp.status, corpo };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  }
);

// Pede um novo QR Code pra reconectar a instância "gw" (achado real,
// 2026-09-18: estava com state "close", ninguém tinha sido avisado). Chama
// /instance/connect, que reinicia a sessão e devolve o QR em base64 — o
// João escaneia pelo WhatsApp do celular pareado.
exports.reconectarEvolution = onCall(
  { secrets: [evolutionApiKey], cors: true, invoker: "public", timeoutSeconds: 60 },
  async () => {
    try {
      const resp = await fetch(`${EVOLUTION_API_URL}/instance/connect/${EVOLUTION_INSTANCE}`, {
        headers: { "apikey": evolutionApiKey.value() },
        signal: AbortSignal.timeout(45000)
      });
      const texto = await resp.text();
      let corpo;
      try { corpo = JSON.parse(texto); } catch { corpo = texto; }
      return { ok: resp.ok, status: resp.status, corpo };
    } catch (err) {
      return { ok: false, erro: err.message, causa: err.cause ? String(err.cause) : null };
    }
  }
);

// Mesma lógica de enviarWhatsAppEvolution, mas pra imagem (endpoint
// sendMedia em vez de sendText). "buffer" é o PNG já pronto (ex: retorno de
// gerarImagemExtrato).
async function enviarImagemEvolution(buffer, filename, caption, apiKeyValue, destinatarios = EVOLUTION_DESTINATARIOS) {
  if (WHATSAPP_INDISPONIVEL) {
    const legendaComDestino = `${caption || ""}\n\n📤 Enviar por WhatsApp para: ${destinatarios.join(", ")}`;
    await enviarFotoTelegram(buffer, filename, legendaComDestino);
    return;
  }
  const mediaBase64 = buffer.toString("base64");
  const erros = [];
  for (const numero of destinatarios) {
    const resp = await fetch(`${EVOLUTION_API_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`, {
      method: "POST",
      headers: {
        "apikey": apiKeyValue,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        number: numero,
        mediatype: "image",
        mimetype: "image/png",
        media: mediaBase64,
        fileName: filename,
        caption
      })
    });
    if (!resp.ok) {
      const respText = await resp.text();
      erros.push(`${numero}: status ${resp.status} - ${respText.slice(0, 200)}`);
    }
  }
  if (erros.length > 0) {
    throw new Error(`Falha ao enviar imagem via Evolution API para: ${erros.join(" | ")}`);
  }
}

// Chamada direta do app (Rel. Folha) pra mandar o recibo de pagamento como
// imagem, direto pro WhatsApp do funcionário, sem abrir o WhatsApp — mesma
// Evolution API já usada nos avisos automáticos, mas com número dinâmico
// (não a lista fixa EVOLUTION_DESTINATARIOS).
exports.enviarReciboWhatsApp = onCall(
  { secrets: [evolutionApiKey], cors: true, invoker: "public" },
  async (request) => {
    const { telefone, imagemBase64, legenda, nomeArquivo, mimetype } = request.data || {};
    // PDF (2026-12-22): mesmo caminho, mas vai como documento. Só PNG e PDF.
    const ehPdf = mimetype === "application/pdf";
    if (!telefone) throw new HttpsError("invalid-argument", "telefone é obrigatório.");
    if (!imagemBase64) throw new HttpsError("invalid-argument", "imagemBase64 é obrigatória.");

    const digitos = String(telefone).replace(/\D/g, "");
    if (!digitos) throw new HttpsError("invalid-argument", "telefone inválido.");
    const numero = digitos.startsWith("55") && digitos.length >= 12 ? digitos : "55" + digitos;
    const base64Limpo = imagemBase64.includes(",") ? imagemBase64.split(",")[1] : imagemBase64;

    const resp = await fetch(`${EVOLUTION_API_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`, {
      method: "POST",
      headers: { "apikey": evolutionApiKey.value(), "Content-Type": "application/json" },
      body: JSON.stringify({
        number: numero,
        mediatype: ehPdf ? "document" : "image",
        mimetype: ehPdf ? "application/pdf" : "image/png",
        media: base64Limpo,
        fileName: nomeArquivo || (ehPdf ? "documento.pdf" : "recibo.png"),
        caption: legenda || ""
      })
    });
    if (!resp.ok) {
      const respText = await resp.text();
      logger.error("[enviarReciboWhatsApp] falha Evolution API", { numero, status: resp.status, respText: respText.slice(0, 300) });
      throw new HttpsError("internal", `Falha ao enviar imagem: status ${resp.status}`);
    }
    return { enviado: true };
  }
);

// Chamada por caixa/relatorio.html logo após fechar a folha (fecharMedicaoFolha)
// — recebe um recibo já calculado por funcionário (mesma estrutura
// proventos/descontos/liquido do recibo individual em folha/app.js, só que
// os valores vêm de lá prontos porque o fechamento já os calculou; aqui só
// gera a imagem e manda) e envia a imagem de cada um pro Telegram, tudo de
// uma vez. Pedido do João: nenhum recibo individual sai por WhatsApp aqui,
// só a cópia interna pro Telegram — o envio por WhatsApp pro próprio
// funcionário continua manual, pela tela de Recibo em Folha.
exports.enviarRecibosFolhaTelegram = onCall(
  // memory explícita — achado real, 2026-09-18: sem isso a função roda no
  // default de 256MiB e estoura o limite (sharp + fonte + logo já consomem
  // ~260MiB antes mesmo de gerar a imagem), derrubando o envio com "500
  // Internal Server Error" mesmo pra 1 recibo só. Outras funções que geram
  // imagem (extrato_refeicoes_imagem etc.) só funcionam porque rodam dentro
  // do agenteGW, que já tem memory:"512MiB" — essa nunca teve.
  { cors: true, invoker: "public", timeoutSeconds: 120, memory: "512MiB" },
  async (request) => {
    const { recibos } = request.data || {};
    if (!Array.isArray(recibos) || recibos.length === 0) {
      throw new HttpsError("invalid-argument", "recibos deve ser uma lista não vazia.");
    }

    let enviados = 0;
    const erros = [];
    for (const r of recibos) {
      if (!r || !r.nome || !Array.isArray(r.proventos)) continue;
      try {
        const buffer = await gerarImagemRecibo(r);
        await enviarFotoTelegram(buffer, `recibo-${r.nome}.png`, `Recibo — ${r.nome}${r.cargo ? " (" + r.cargo + ")" : ""}`);
        enviados++;
      } catch (err) {
        logger.error("[enviarRecibosFolhaTelegram] falha num recibo", { nome: r.nome, erro: err.message });
        erros.push({ nome: r.nome, erro: err.message });
      }
    }

    return { enviados, total: recibos.length, erros };
  }
);

// Chamada por caixa/relatorio.html logo após fechar a folha, junto com
// enviarRecibosFolhaTelegram — manda UMA imagem só com todos os serviços do
// mapa que acabaram de ser pagos, agrupados por profissional (Local ·
// Serviço · Valor), pedido do João (2026-09-18). memory maior que o recibo
// individual porque a imagem pode ficar bem mais alta (todo mundo numa
// imagem só) — mesma lição do 500 por estouro de memória encontrada hoje.
exports.enviarFolhaProducaoTelegram = onCall(
  { cors: true, invoker: "public", timeoutSeconds: 120, memory: "1GiB" },
  async (request) => {
    const { data, grupos, totalGeral } = request.data || {};
    if (!Array.isArray(grupos) || grupos.length === 0) {
      throw new HttpsError("invalid-argument", "grupos deve ser uma lista não vazia.");
    }
    try {
      const buffer = await gerarImagemFolhaProducao({ data, grupos, totalGeral });
      await enviarFotoTelegram(buffer, "folha-pagamento-producao.png", `Folha de Pagamento da Produção — ${data || ""}`);
      return { enviado: true };
    } catch (err) {
      logger.error("[enviarFolhaProducaoTelegram] falha ao gerar/enviar", { erro: err.message });
      return { enviado: false, erro: err.message };
    }
  }
);

// Dispara assim que uma conta a pagar é criada (não importa a origem — form
// manual em "apagar", adiantamento em "funcionarios", lançamento em "caixa"
// ou lançamento recorrente automático): se o vencimento já é hoje, avisa na
// hora em vez de esperar o resumo das 8h. Marca avisoImediatoEnviadoEm pra
// o resumo diário não avisar de novo a mesma conta no mesmo dia.
exports.avisoContaVencendoHoje = onDocumentCreated(
  { document: "contasPagar/{contaId}", secrets: [evolutionApiKey] },
  async (event) => {
    const c = event.data?.data();
    if (!c || c.status !== "aberto") return;

    const venc = parseDataVencimento(c.data);
    if (venc === null) return;

    const hojeStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const hoje = new Date(hojeStr + "T00:00:00-03:00").getTime();
    if (venc !== hoje) return;

    const texto = [
      "Nova conta a pagar vencendo hoje:",
      "",
      linhaContaPagar(c)
    ].join("\n");

    try {
      await enviarWhatsAppEvolution(texto, evolutionApiKey.value());
    } catch (e) {
      logger.error("Erro ao enviar aviso imediato de conta vencendo hoje:", e.message);
      throw e;
    }

    await event.data.ref.update({ avisoImediatoEnviadoEm: admin.firestore.FieldValue.serverTimestamp() });
    logger.info("[avisoContaVencendoHoje] aviso imediato enviado", { descricao: c.descricao, valor: c.valor });
  }
);

// Dispara quando uma conta a pagar de adiantamento salarial (descrição
// começando com "Adiantamento" — padrão usado tanto na solicitação em
// Funcionários quanto no lançamento direto pelo Caixa, com ou sem ":") é baixada
// integralmente no Caixa (baixarContaAPagar em caixa/app.js muda o status
// pra "baixado"). Avisa pra um grupo de destinatários diferente do alerta
// de vencimento.
exports.avisoPagamentoAdiantamento = onDocumentUpdated(
  { document: "contasPagar/{contaId}", secrets: [evolutionApiKey] },
  async (event) => {
    const antes = event.data.before.data();
    const depois = event.data.after.data();
    if (!antes || !depois) return;
    if (antes.status === "baixado" || depois.status !== "baixado") return;
    const nomeExtraido = extrairNomeAdiantamento(depois.descricao);
    if (!nomeExtraido) return;

    const nome = nomeExtraido;
    const valorPago = depois.valorOriginal !== undefined ? depois.valorOriginal : depois.valor;

    const texto = [
      "Adiantamento pago no Caixa:",
      "",
      `${nome} - ${fmtMoeda(valorPago)} - pago em ${depois.dataBaixa || ""}`
    ].join("\n");

    try {
      await enviarWhatsAppEvolution(texto, evolutionApiKey.value(), EVOLUTION_DESTINATARIOS_ADIANTAMENTO);
    } catch (e) {
      logger.error("Erro ao enviar aviso de pagamento de adiantamento:", e.message);
      throw e;
    }

    logger.info("[avisoPagamentoAdiantamento] aviso enviado", { nome, valorPago });
  }
);

// ── Adiantamento → Contas a Receber (pedido do João, 2026-12-05) ──────────
// Todo adiantamento de salário pago (conta a pagar "Adiantamento: ..."
// baixada, ou lançamento direto no Caixa com origem *->ADIANTAMENTO) vira
// um documento individual em contasReceber (tipo "adiantamento"), com
// vencimento = data do pagamento (só o PIN 2248 altera, em A Receber). A
// Folha passa a descontar só os documentos em aberto JÁ VENCIDOS e, ao pagar
// a folha, baixa cada um (baixadoPor "folha"); também dá pra baixar direto
// no Caixa como entrada (BAIXA CTAS A RECEBER). O documento de origem ganha
// contaReceberId e a partir daí não é mais somado direto pela Folha — a
// fonte de verdade do saldo em aberto é o contasReceber.
function hojeBRServidor() {
  const d = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
}

async function criarReceberDeAdiantamento(fonteRef, dados) {
  await db.runTransaction(async tx => {
    const fonte = await tx.get(fonteRef);
    if (!fonte.exists || fonte.data().contaReceberId) return;
    const recRef = db.collection("contasReceber").doc();
    tx.set(recRef, {
      tipo: "adiantamento",
      data: dados.data, vencimento: dados.data,
      descricao: dados.descricao,
      valor: Number(dados.valor) || 0,
      status: "aberto",
      funcionarioNome: dados.nome,
      funcionarioId: dados.funcionarioId || null,
      funcionarioCpf: dados.funcionarioCpf || null,
      fontePath: fonteRef.path,
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
    tx.update(fonteRef, { contaReceberId: recRef.id });
  });
}

// Lançamento deixou de ser adiantamento (ex.: virou diária) → remove o
// documento do A Receber se ele ainda estiver em aberto.
async function desfazerReceberDeAdiantamento(fonteRef, contaReceberId) {
  const recRef = db.collection("contasReceber").doc(contaReceberId);
  await db.runTransaction(async tx => {
    const rec = await tx.get(recRef);
    if (rec.exists && rec.data().status === "baixado") return; // já quitado: não mexe
    if (rec.exists) tx.delete(recRef);
    tx.update(fonteRef, { contaReceberId: admin.firestore.FieldValue.delete() });
  });
}

exports.adiantamentoContaPagarParaReceber = onDocumentWritten("contasPagar/{contaId}", async (event) => {
  const depois = event.data.after.exists ? event.data.after.data() : null;
  if (!depois) return;
  const nome = extrairNomeAdiantamento(depois.descricao);
  if (depois.contaReceberId) {
    if (!nome) await desfazerReceberDeAdiantamento(event.data.after.ref, depois.contaReceberId);
    return;
  }
  if (!nome || depois.status !== "baixado" || depois.descontadoDaFolha) return;
  const valor = depois.valorOriginal !== undefined ? depois.valorOriginal : depois.valor;
  if (!(Number(valor) > 0)) return;
  await criarReceberDeAdiantamento(event.data.after.ref, {
    data: depois.dataBaixa || depois.data || hojeBRServidor(),
    descricao: depois.descricao, valor, nome,
    funcionarioId: depois.funcionarioId, funcionarioCpf: depois.funcionarioCpf
  });
});

exports.adiantamentoCaixaParaReceber = onDocumentWritten("lancamentos/{lancId}", async (event) => {
  const depois = event.data.after.exists ? event.data.after.data() : null;
  if (!depois) return;
  const ehAdiant = depois.origem === "ANE->ADIANTAMENTO" || depois.origem === "JOAO->ADIANTAMENTO";
  const nome = ehAdiant ? extrairNomeAdiantamento(depois.descricao) : null;
  if (depois.contaReceberId) {
    // ANTECIPACAO = já descontado na folha antiga; só desfaz se deixou de ser adiantamento de vez.
    const continua = nome || (depois.origem || "").endsWith("ANTECIPACAO");
    if (!continua) await desfazerReceberDeAdiantamento(event.data.after.ref, depois.contaReceberId);
    return;
  }
  if (!nome || !(Number(depois.saida) > 0)) return;
  await criarReceberDeAdiantamento(event.data.after.ref, {
    data: depois.data || hojeBRServidor(),
    descricao: depois.descricao, valor: depois.saida, nome,
    funcionarioId: depois.funcionarioId, funcionarioCpf: depois.funcionarioCpf
  });
});

// Toda segunda de manhã cedo, o "Total geral disponível" pra adiantamentos
// (Configurações → Adiantamentos) volta sozinho pro valor-base de R$ 100 —
// pedido do João, 2026-09-25: durante a semana ele vai aumentando esse valor
// à mão (PIN completo) conforme sobra caixa, mas a semana sempre começa do
// mesmo jeito, sem ele precisar lembrar de resetar. Só mexe nesse campo — o
// limite individual por funcionário não é afetado. Se o valor-base mudar,
// atualizar aqui E em configuracoes/app.js (DEFAULTS.capitalAdiantamentoSemanal).
exports.resetarCapitalAdiantamentoSemanal = onSchedule(
  { schedule: "5 0 * * 1", timeZone: "America/Sao_Paulo" },
  async () => {
    await db.collection("configuracoes").doc("geral").set(
      { capitalAdiantamentoSemanal: 100 },
      { merge: true }
    );
    logger.info("[resetarCapitalAdiantamentoSemanal] resetado para R$ 100");
  }
);

function normTexto(s) {
  return String(s || "")
    .normalize("NFD")
    .split("")
    .filter(ch => { const code = ch.charCodeAt(0); return code < 0x0300 || code > 0x036f; })
    .join("")
    .toUpperCase();
}

// Dispara quando o juros de uma antecipação/empréstimo da BBS Fomento é
// lançado no Caixa (descrição com "BBS" e "JUROS" juntos, ex: "JUROS BBS
// FOMENTO" ou "JÚROS BBS FOMENYO NF85" — normaliza acento/maiúscula pra não
// depender de digitação exata). Procura, entre os lançamentos mais recentes
// anteriores a este, o último com "BBS" (sem "JUROS") e entrada > 0 — é o
// valor bruto creditado que esse juros está descontando. Se não achar um
// par claro, não envia nada (evita mandar número errado sem revisão humana).
exports.avisoJurosBbsFomento = onDocumentCreated(
  { document: "lancamentos/{lancamentoId}", secrets: [evolutionApiKey] },
  async (event) => {
    const c = event.data?.data();
    if (!c || !(c.saida > 0)) return;

    const desc = normTexto(c.descricao);
    if (!desc.includes("BBS") || !desc.includes("JUROS")) return;

    const snap = await db.collection("lancamentos")
      .orderBy("criadoEm", "desc")
      .where("criadoEm", "<", c.criadoEm)
      .limit(20)
      .get();

    const bruto = snap.docs
      .map(d => d.data())
      .find(l => {
        if (!(l.entrada > 0)) return false;
        const t = normTexto(l.descricao);
        return t.includes("BBS") && !t.includes("JUROS");
      });

    if (!bruto) {
      logger.warn("[avisoJurosBbsFomento] juros da BBS lançado sem achar o bruto correspondente nos últimos 20 lançamentos", { descricao: c.descricao, saida: c.saida });
      return;
    }

    const valorBruto = Number(bruto.entrada) || 0;
    const juros = Number(c.saida) || 0;
    const creditado = valorBruto - juros;

    try {
      const buffer = await gerarImagemOperacaoBBS({ bruto: valorBruto, juros, liquido: creditado });
      await enviarImagemEvolution(buffer, "operacao-bbs-fomento.png", "Operação BBS Fomento", evolutionApiKey.value(), ["5581992114764"]);
    } catch (e) {
      logger.error("Erro ao enviar aviso de juros BBS Fomento:", e.message);
      throw e;
    }

    logger.info("[avisoJurosBbsFomento] aviso enviado", { valorBruto, juros, creditado });
  }
);

// Dispara em TODO registro novo de ponto tipo "entrada" (kiosk do Ponto,
// assistente etc. — Firestore trigger não distingue origem) e manda uma
// confirmação por WhatsApp pro próprio funcionário, no telefone cadastrado
// em Funcionários. Só dispara na criação (onDocumentCreated), não em
// edições (editar_ponto atualiza o mesmo doc em vez de criar outro) — pra
// não reenviar confirmação toda vez que um horário é corrigido. Se o
// funcionário não tiver telefone cadastrado, fica em silêncio.
exports.avisoRegistroEntrada = onDocumentCreated(
  { document: "pontos/{pontoId}", secrets: [evolutionApiKey] },
  async (event) => {
    // SUSPENSO em 2026-09-04: suspeita de que a rajada de confirmações de
    // ponto (vários funcionários batendo entrada quase juntos, ~6h20) esteja
    // sobrecarregando a sessão do WhatsApp na Evolution API e causando a
    // desconexão diária "device_removed" (ver evolution_api_vm.md). Reativar
    // só depois de confirmar se o problema para de acontecer sem isso.
    return;
    // eslint-disable-next-line no-unreachable
    const p = event.data?.data();
    if (!p || p.tipo !== "entrada" || !p.funcionarioId) return;

    const funcDoc = await db.collection("funcionarios").doc(p.funcionarioId).get();
    if (!funcDoc.exists) return;
    const f = funcDoc.data();
    const nome = f.nome || p.funcionarioNome || "";
    const numero = formatarNumeroWhatsApp(f.telefone);

    const ts = p.timestamp && p.timestamp.toDate ? p.timestamp.toDate() : new Date();
    const hora = ts.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
    const dataStr = ts.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

    // Sem telefone cadastrado: em vez de ficar em silêncio, avisa o
    // responsável (WHATSAPP_DESTINO) pra corrigir o cadastro o quanto antes
    // — sem isso, esse funcionário nunca recebe confirmação nenhuma e
    // ninguém percebe que o telefone está faltando.
    if (!numero) {
      const avisoFaltaTelefone = [
        "⚠️ Funcionário sem telefone cadastrado",
        "",
        nome,
        `Entrada registrada: ${hora} — ${dataStr}`,
        "",
        "Corrija o telefone em Funcionários pra ele passar a receber a confirmação de ponto."
      ].join("\n");
      try {
        await enviarWhatsAppEvolution(avisoFaltaTelefone, evolutionApiKey.value(), [WHATSAPP_DESTINO]);
      } catch (e) {
        logger.error("[avisoRegistroEntrada] erro ao avisar falta de telefone:", e.message);
        throw e;
      }
      logger.info("[avisoRegistroEntrada] funcionário sem telefone, aviso enviado ao responsável", { funcionario: nome });
      return;
    }

    const texto = [
      "✅ Ponto registrado",
      "",
      nome,
      `Entrada: ${hora} — ${dataStr}`
    ].join("\n");

    try {
      await enviarWhatsAppEvolution(texto, evolutionApiKey.value(), [numero]);
    } catch (e) {
      logger.error("[avisoRegistroEntrada] erro ao enviar confirmação de entrada:", e.message);
      throw e;
    }

    logger.info("[avisoRegistroEntrada] confirmação enviada", { funcionario: nome, numero });
  }
);

// Roda toda manhã e avisa no WhatsApp quais contas em "contasPagar" vencem
// hoje ou já passaram da data e ainda não foram baixadas. Contas que já
// levaram o aviso imediato (avisoContaVencendoHoje, acima) no mesmo dia da
// criação não entram de novo no bloco "Vencendo hoje" pra não duplicar aviso.
exports.alertaContasVencidas = onSchedule(
  { schedule: "0 8 * * *", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey] },
  async () => {
    const hojeStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const hoje = new Date(hojeStr + "T00:00:00-03:00").getTime();

    const snap = await db.collection("contasPagar").where("status", "==", "aberto").get();
    if (snap.empty) return;

    const abertasComVenc = snap.docs
      .map(doc => doc.data())
      .map(c => ({ c, venc: parseDataVencimento(c.data) }))
      .filter(({ venc }) => venc !== null && venc <= hoje)
      .sort((a, b) => a.venc - b.venc);

    if (abertasComVenc.length === 0) return;

    const vencendoHoje = abertasComVenc
      .filter(({ c, venc }) => venc === hoje && !c.avisoImediatoEnviadoEm)
      .map(({ c }) => c);
    const vencidas = abertasComVenc.filter(({ venc }) => venc < hoje).map(({ c }) => c);

    if (vencendoHoje.length === 0 && vencidas.length === 0) return;

    const blocos = [];
    if (vencendoHoje.length > 0) {
      blocos.push(`Vencendo hoje (${vencendoHoje.length}):`, "", ...vencendoHoje.map(linhaContaPagar), "");
    }
    if (vencidas.length > 0) {
      blocos.push(`Vencidas (${vencidas.length}):`, "", ...vencidas.map(linhaContaPagar), "");
    }
    const totalGeral = [...vencendoHoje, ...vencidas].reduce((acc, c) => acc + (c.valor || 0), 0);
    blocos.push(`Total: ${fmtMoeda(totalGeral)}`);

    const texto = blocos.join("\n");

    try {
      await enviarWhatsAppEvolution(texto, evolutionApiKey.value());
    } catch (e) {
      logger.error("Erro ao enviar alerta de contas vencidas:", e.message);
      throw e;
    }

    logger.info(`[alertaContasVencidas] enviado: ${vencendoHoje.length} vencendo hoje, ${vencidas.length} vencida(s)`, { totalGeral });
  }
);

// Roda de segunda a sexta às 9:44, 15 minutos antes do relatorioRefeicoesHoje
// (9:59) — checa se a instância "gw" da Evolution API está com a conexão
// aberta e avisa pelo Telegram SE NÃO estiver. Achado real, 2026-09-18: o
// WhatsApp caiu sem nenhum aviso (nem o Telegram, que hoje só é usado como
// fallback manual em alguns pontos, avisou), o relatório de refeições das
// 10:15 não foi enviado ao restaurante e o João só percebeu quando já
// precisou levar o almoço na obra na mão. Esse check dá margem pra
// reconectar (ou avisar o restaurante por fora) antes do envio automático
// falhar de verdade.
exports.checarWhatsAppDiario = onSchedule(
  { schedule: "44 9 * * 1-5", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey] },
  async () => {
    let state = null;
    try {
      const resp = await fetch(`${EVOLUTION_API_URL}/instance/connectionState/${EVOLUTION_INSTANCE}`, {
        headers: { "apikey": evolutionApiKey.value() },
        signal: AbortSignal.timeout(15000)
      });
      const corpo = await resp.json();
      state = corpo?.instance?.state;
    } catch (err) {
      logger.error("[checarWhatsAppDiario] falha ao consultar status", { erro: err.message });
      await enviarTextoTelegram(`⚠️ GW: não consegui checar o status do WhatsApp da instância "gw" (erro: ${err.message}). Confira manualmente antes dos envios automáticos de hoje (relatório de refeições às 9:59).`);
      return;
    }
    if (state !== "open") {
      logger.error("[checarWhatsAppDiario] WhatsApp desconectado", { state });
      await enviarTextoTelegram(`⚠️ GW: WhatsApp da instância "gw" está desconectado (estado: "${state}"). O relatório de refeições das 9:59 e outros envios automáticos por WhatsApp vão FALHAR hoje até reconectar.`);
    } else {
      logger.info("[checarWhatsAppDiario] WhatsApp conectado normalmente");
    }
  }
);

// ── Balanços quinzenais: lembrete diário (pedido do João, 2026-12-01) ────
// Todo dia 15 e todo fim de mês fecha um balanço (tela Balanço, botão
// "Fechar balanço" — grava balancos/{AAAA-MM-DD do fim do período} com
// status "fechado"). Esta função roda TODO DIA às 9:00: garante que o
// período mais recente já vencido tenha documento (status "pendente") e,
// pra cada balanço ainda não fechado, manda WhatsApp pro João — pedindo a
// medição do período (a primeira registrada depois do fim dele) se ainda
// não foi registrada, ou só o fechamento se a medição já está lá. Para
// sozinha quando o balanço é fechado.
const INICIO_BALANCOS_ISO = "2026-11-30"; // primeiro período: 16–30/11/2026
const NUMERO_JOAO = "5581992114764";
const LINK_BALANCO = "https://sistema.gwrevestimentos.com.br/balanco/";

function _isoLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function _dmyIso(iso) {
  const [a, m, d] = iso.split("-");
  return `${d}/${m}/${a}`;
}
function _ultimoFimPeriodoBalanco(hojeISO) {
  const [a, m, d] = hojeISO.split("-").map(Number);
  const ultimoDia = new Date(a, m, 0).getDate();
  if (d === ultimoDia) return hojeISO;
  if (d >= 15) return _isoLocal(new Date(a, m - 1, 15));
  return _isoLocal(new Date(a, m - 1, 0));
}
function _inicioPeriodoBalanco(fimISO) {
  const [a, m, d] = fimISO.split("-").map(Number);
  return _isoLocal(new Date(a, m - 1, d === 15 ? 1 : 16));
}
function _fimPeriodoSeguinteBalanco(fimISO) {
  const [a, m, d] = fimISO.split("-").map(Number);
  return _isoLocal(d === 15 ? new Date(a, m, 0) : new Date(a, m, 15));
}
function _dataMedicaoISO(s) {
  const mm = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(String(s || "").trim());
  if (!mm) return null;
  const ano = mm[3].length === 2 ? "20" + mm[3] : mm[3];
  return `${ano}-${mm[2].padStart(2, "0")}-${mm[1].padStart(2, "0")}`;
}

exports.lembreteBalancoPendente = onSchedule(
  { schedule: "0 9 * * *", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey] },
  async () => {
    const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const ultFim = _ultimoFimPeriodoBalanco(hojeISO);
    if (ultFim >= INICIO_BALANCOS_ISO) {
      const ref = db.collection("balancos").doc(ultFim);
      const snap = await ref.get();
      if (!snap.exists) {
        await ref.set({
          periodoIni: _inicioPeriodoBalanco(ultFim), periodoFim: ultFim, status: "pendente",
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        });
      }
    }

    const [balSnap, medSnap] = await Promise.all([
      db.collection("balancos").get(),
      db.collection("medicoes").get()
    ]);
    // Data de REGISTRO da medição (criadoEm, em horário de Brasília; cai pro
    // campo "data" se não houver) — a medição do período é a primeira
    // registrada depois do fim dele (pedido do João, 2026-12-01).
    const medicoes = medSnap.docs.map(d => {
      const m = d.data();
      const c = m.criadoEm && m.criadoEm.toDate ? m.criadoEm.toDate() : null;
      const iso = c ? c.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }) : _dataMedicaoISO(m.data);
      return { nome: m.nome || "?", iso };
    }).filter(m => m.iso);
    const pendentes = balSnap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(b => b.status !== "fechado" && b.periodoFim && b.periodoFim <= hojeISO)
      .sort((a, b) => a.periodoFim.localeCompare(b.periodoFim));
    if (!pendentes.length) {
      logger.info("[lembreteBalancoPendente] nenhum balanço pendente");
      return;
    }

    const linhas = pendentes.map(b => {
      const ate = _fimPeriodoSeguinteBalanco(b.periodoFim);
      const meds = medicoes.filter(m => m.iso > b.periodoFim && m.iso <= ate).sort((x, y) => x.iso.localeCompare(y.iso)).map(m => m.nome);
      const per = `${_dmyIso(b.periodoIni)} a ${_dmyIso(b.periodoFim)}`;
      return meds.length
        ? `• ${per}: medição registrada (${meds.join(", ")}) — falta só fechar o balanço.`
        : `• ${per}: ⚠️ falta registrar a MEDIÇÃO (a primeira registrada depois de ${_dmyIso(b.periodoFim)}).`;
    });
    const texto = [
      `📊 Balanço${pendentes.length > 1 ? "s" : ""} pendente${pendentes.length > 1 ? "s" : ""}:`,
      "",
      ...linhas,
      "",
      `Feche em: ${LINK_BALANCO}`,
      "(Esse lembrete chega todo dia até o balanço ser fechado.)"
    ].join("\n");
    await enviarWhatsAppEvolution(texto, evolutionApiKey.value(), [NUMERO_JOAO]);
    logger.info("[lembreteBalancoPendente] enviado", { pendentes: pendentes.map(b => b.id) });
  }
);

// Roda de segunda a sexta às 9:59 (não roda sábado nem domingo) e manda a
// imagem do extrato de refeições (café da manhã: entrada antes das 7h;
// almoço: entrada antes das 10:30) do dia atual pelo WhatsApp — mesma
// imagem gerada pela ferramenta extrato_refeicoes_imagem do agenteGW, mas
// automática e diária, via Evolution API em vez de Telegram.
exports.relatorioRefeicoesHoje = onSchedule(
  { schedule: "59 9 * * 1-5", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey] },
  async () => {
    const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const dados = await calcularRefeicoesHojeComNomes(hojeISO);
    // Feriado (calendário do Rel. Ponto) sem nenhuma refeição: não envia
    // (pedido do João, 2026-12-21). Se alguém trabalhar no feriado, sai normal.
    if (!dados.cafeNomes.length && !dados.almocoNomes.length && (await carregarFeriados()).includes(hojeISO)) {
      logger.info("[relatorioRefeicoesHoje] feriado sem refeições — não enviado", { hojeISO });
      return;
    }
    const buffer = await gerarImagemRefeicoesHoje(dados);

    try {
      await enviarImagemEvolution(
        buffer,
        `refeicoes_${hojeISO}.png`,
        "Refeições de Hoje",
        evolutionApiKey.value(),
        EVOLUTION_DESTINATARIOS_REFEICOES
      );
    } catch (e) {
      logger.error("Erro ao enviar relatório de refeições de hoje:", e.message);
      throw e;
    }

    logger.info("[relatorioRefeicoesHoje] enviado", {
      cafe: dados.cafeNomes.length,
      almoco: dados.almocoNomes.length
    });
  }
);

// Roda de segunda a sexta às 10:00 (NÃO roda sábado nem domingo — pedido do
// João, 2026-09-19: no sábado mandou "13 funcionários sem ponto" sem ter
// expediente) e avisa via WhatsApp
// quais funcionários ativos ainda não bateram entrada hoje — mesmo cálculo
// do card "Ponto (Hoje)" da Visão Geral (cruza funcionarios.ativo com pontos
// do dia, tentando casar por funcionarioId e caindo pro nome se precisar).
// Só manda mensagem se houver alguém faltando; se todo mundo já bateu
// ponto, fica em silêncio.
// Mesmo cálculo usado nos dois horários abaixo (9:00 e 9:40) — extraído pra
// não duplicar a lógica de "quem ainda não bateu entrada hoje".
// Funcionários com falta/suspensão registrada hoje (Rel. Ponto) — o dia
// deles está encerrado, então ficam fora dos alertas/lembretes de ponto
// (pedido do João, 2026-10-28).
async function idsComOcorrenciaNoDia(hojeISO) {
  const snap = await db.collection("ocorrencias").where("dataISO", "==", hojeISO).get();
  return new Set(snap.docs.map(d => d.data().funcionarioId).filter(Boolean));
}

async function checarEAvisarPontoEmAberto() {
  const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  if ((await carregarFeriados()).includes(hojeISO)) return 0;
  const dataInicio = new Date(hojeISO + "T00:00:00-03:00");
  const dataFim = new Date(hojeISO + "T23:59:59-03:00");

  const [funcSnap, pontosSnap] = await Promise.all([
    db.collection("funcionarios").get(),
    db.collection("pontos")
      .where("tipo", "==", "entrada")
      .where("timestamp", ">=", dataInicio)
      .where("timestamp", "<=", dataFim)
      .get()
  ]);

  const funcAtivos = funcSnap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(f => f.ativo !== false);

  const idsComEntrada = new Set();
  const nomesComEntrada = new Set();
  pontosSnap.docs.forEach(d => {
    const p = d.data();
    if (p.funcionarioId) idsComEntrada.add(p.funcionarioId);
    if (p.funcionarioNome) nomesComEntrada.add(p.funcionarioNome);
  });

  const comOcorrencia = await idsComOcorrenciaNoDia(hojeISO);
  const naoBateram = funcAtivos.filter(f => !idsComEntrada.has(f.id) && !nomesComEntrada.has(f.nome) && !comOcorrencia.has(f.id));

  if (naoBateram.length === 0) return 0;

  const texto = [
    `Funcionários sem bater ponto hoje (${naoBateram.length}):`,
    "",
    ...naoBateram.map(f => `- ${f.nome || "(sem nome)"}`)
  ].join("\n");

  await enviarWhatsAppEvolutionEscalonado(texto, evolutionApiKey.value(), EVOLUTION_DESTINATARIOS_PONTO_ESCALONADOS);
  return naoBateram.length;
}

exports.alertaPontoEmAberto = onSchedule(
  // timeoutSeconds alto por causa do envio escalonado (até ~10min no pior
  // caso, 3 destinatários com 1-5min entre cada — pedido do João, 2026-10-14).
  { schedule: "0 9 * * 1-5", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey], timeoutSeconds: 900 },
  async () => {
    try {
      const total = await checarEAvisarPontoEmAberto();
      logger.info(`[alertaPontoEmAberto] ${total || 0} funcionário(s) sem ponto`);
    } catch (e) {
      logger.error("Erro ao enviar alerta de ponto em aberto:", e.message);
      throw e;
    }
  }
);

// Segundo aviso, 40 minutos depois do primeiro — pedido do João, 2026-09-25:
// se ainda faltar alguém às 9:40, manda a lista de novo (mesma lógica,
// mesmos destinatários escalonados do de 9:00; fica em silêncio se todo
// mundo já bateu ponto entre os dois horários).
exports.alertaPontoEmAberto940 = onSchedule(
  { schedule: "40 9 * * 1-5", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey], timeoutSeconds: 900 },
  async () => {
    try {
      const total = await checarEAvisarPontoEmAberto();
      logger.info(`[alertaPontoEmAberto940] ${total || 0} funcionário(s) sem ponto`);
    } catch (e) {
      logger.error("Erro ao enviar segundo alerta de ponto em aberto:", e.message);
      throw e;
    }
  }
);

// Avisa quem esqueceu de bater a SAÍDA hoje — substitui o fechamento
// automático que existia em index.html (fecharSaidasPendentesPonto),
// removido a pedido do João, 2026-10-06: aquele mecanismo inventava um
// horário de saída (sempre 12:00 do dia seguinte), o que distorcia o
// cálculo de diária por hora dos ajudantes (vários casos reais de valor
// errado ou R$0 por causa de um horário chutado). Agora só avisa — quem
// esqueceu continua sem saída até alguém corrigir de verdade.
// Mesmos destinatários do alerta de entrada em aberto, na mesma ordem
// escalonada (Welington, Antônio, João). Horário (19:10) escolhido pra dar
// folga depois do fim do expediente normal, fora de :00/:30 de propósito.
async function checarEAvisarSaidaEmAberto() {
  const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  if ((await carregarFeriados()).includes(hojeISO)) return 0;
  const dataInicio = new Date(hojeISO + "T00:00:00-03:00");
  const dataFim = new Date(hojeISO + "T23:59:59-03:00");

  const [funcSnap, pontosSnap] = await Promise.all([
    db.collection("funcionarios").get(),
    db.collection("pontos")
      .where("timestamp", ">=", dataInicio)
      .where("timestamp", "<=", dataFim)
      .get()
  ]);

  const funcAtivos = funcSnap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(f => f.ativo !== false);

  // Pareia entrada->saída em ordem, por funcionário — mesma lógica de
  // calcularExtratoPonto: sobra entrada sem saída = dia incompleto.
  const eventosPorFunc = new Map();
  pontosSnap.docs.forEach(d => {
    const p = d.data();
    if (!p.funcionarioId || !p.timestamp || !p.tipo) return;
    if (!eventosPorFunc.has(p.funcionarioId)) eventosPorFunc.set(p.funcionarioId, []);
    eventosPorFunc.get(p.funcionarioId).push({ tipo: p.tipo, ts: p.timestamp.toDate() });
  });

  const comOcorrencia = await idsComOcorrenciaNoDia(hojeISO);
  const semSaida = funcAtivos.filter(f => {
    if (comOcorrencia.has(f.id)) return false;
    const eventos = (eventosPorFunc.get(f.id) || []).sort((a, b) => a.ts - b.ts);
    if (!eventos.some(e => e.tipo === "entrada")) return false; // nem bateu entrada hoje
    let abertura = null;
    eventos.forEach(e => {
      if (e.tipo === "entrada") abertura = e.ts;
      else if (e.tipo === "saida" && abertura) abertura = null;
    });
    return abertura !== null; // sobrou entrada sem saída
  });

  if (semSaida.length === 0) return 0;

  const texto = [
    `Funcionários sem bater a saída hoje (${semSaida.length}):`,
    "",
    ...semSaida.map(f => `- ${f.nome || "(sem nome)"}`)
  ].join("\n");

  await enviarWhatsAppEvolutionEscalonado(texto, evolutionApiKey.value(), EVOLUTION_DESTINATARIOS_PONTO_ESCALONADOS);
  return semSaida.length;
}

exports.alertaSaidaEmAberto = onSchedule(
  { schedule: "10 19 * * 1-5", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey], timeoutSeconds: 900 },
  async () => {
    try {
      const total = await checarEAvisarSaidaEmAberto();
      logger.info(`[alertaSaidaEmAberto] ${total || 0} funcionário(s) sem saída`);
    } catch (e) {
      logger.error("Erro ao enviar alerta de saída em aberto:", e.message);
      throw e;
    }
  }
);

// Feriados nacionais (fixos + móveis, calculados a partir da Páscoa) que a
// GW observa. Ajustar manualmente aqui se a empresa trocar algum feriado
// por outro dia específico (o João avisou que isso acontece).
const FERIADOS_GW = [
  "2026-01-01", "2026-02-16", "2026-02-17", "2026-04-03", "2026-04-21",
  "2026-05-01", "2026-06-04", "2026-09-07", "2026-10-12", "2026-11-02",
  "2026-11-15", "2026-11-20", "2026-12-25",
  "2027-01-01", "2027-02-08", "2027-02-09", "2027-03-26", "2027-04-21",
  "2027-05-01", "2027-05-27", "2027-09-07", "2027-10-12", "2027-11-02",
  "2027-11-15", "2027-11-20", "2027-12-25"
];

// Desde 2026-11-02 os feriados são cadastrados pelo calendário do Rel. Ponto
// (configuracoes/feriados.datas, "AAAA-MM-DD"); a lista acima vira reserva
// caso a leitura falhe.
async function carregarFeriados() {
  try {
    const snap = await db.collection("configuracoes").doc("feriados").get();
    const datas = snap.exists ? snap.data().datas : null;
    return Array.isArray(datas) ? datas : FERIADOS_GW;
  } catch (e) {
    logger.error("[carregarFeriados] usando lista fixa", { erro: e.message });
    return FERIADOS_GW;
  }
}

// Variantes do texto do lembrete — manda uma diferente a cada envio (não
// sempre o mesmo texto pra números diferentes), reduz mais um pouco o
// padrão "mensagem em massa idêntica" que o WhatsApp vigia.
const VARIANTES_LEMBRETE_PONTO = [
  nome => `Olá${nome ? " " + nome : ""}, aqui é da GW. Notamos que você ainda não registrou sua entrada no ponto hoje. Por favor, registre assim que possível.`,
  nome => `Oi${nome ? " " + nome : ""}! Vimos que sua entrada no ponto ainda não foi registrada hoje. Pode bater assim que der?`,
  nome => `${nome ? nome + ", tudo bem? " : ""}Aqui é da GW — seu ponto de entrada de hoje ainda não apareceu no sistema. Registre quando puder.`,
  nome => `Bom dia${nome ? ", " + nome : ""}! Só um lembrete da GW: sua entrada no ponto ainda está em aberto hoje.`
];

// Pedido do João (2026-09-10, ajustado em 2026-09-12 depois de um incidente
// real de restrição da conta): além do resumo pro responsável
// (alertaPontoEmAberto, 10h), cobra CADA funcionário que ainda não bateu
// ponto às 9h30, diretamente no WhatsApp dele — mas só em dia de expediente
// normal. Dois travas de segurança adicionadas depois que essa function
// mandou mensagem pra 13 dos 14 funcionários num sábado e a conta levou uma
// restrição oficial do WhatsApp por "atividade em massa" 21min depois:
// (1) não roda em feriado (fins de semana já saem pelo cron "1-5");
// (2) se tiver mais de 5 faltantes de uma vez, é sinal de dia sem
// expediente (feriado trocado, evento etc.) e não de gente esquecendo o
// ponto — nesse caso não manda nada a ninguém, só avisa o João pelo
// Telegram. Quando manda de verdade, é um de cada vez com intervalo
// aleatório de 1 a 3 minutos entre eles, texto variando a cada envio.
exports.lembretePontoIndividual = onSchedule(
  { schedule: "30 9 * * 1-5", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey], timeoutSeconds: 1800 },
  async () => {
    const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    if ((await carregarFeriados()).includes(hojeISO)) return;

    const dataInicio = new Date(hojeISO + "T00:00:00-03:00");
    const dataFim = new Date(hojeISO + "T23:59:59-03:00");

    const [funcSnap, pontosSnap] = await Promise.all([
      db.collection("funcionarios").get(),
      db.collection("pontos")
        .where("tipo", "==", "entrada")
        .where("timestamp", ">=", dataInicio)
        .where("timestamp", "<=", dataFim)
        .get()
    ]);

    const funcAtivos = funcSnap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(f => f.ativo !== false);

    const idsComEntrada = new Set();
    const nomesComEntrada = new Set();
    pontosSnap.docs.forEach(d => {
      const p = d.data();
      if (p.funcionarioId) idsComEntrada.add(p.funcionarioId);
      if (p.funcionarioNome) nomesComEntrada.add(p.funcionarioNome);
    });

    const comOcorrencia = await idsComOcorrenciaNoDia(hojeISO);
    const naoBateram = funcAtivos.filter(f => !idsComEntrada.has(f.id) && !nomesComEntrada.has(f.nome) && !comOcorrencia.has(f.id));
    if (naoBateram.length === 0) return;

    if (naoBateram.length > 5) {
      const nomes = naoBateram.map(f => f.nome).join(", ");
      await enviarTextoTelegram(`⚠️ GW: ${naoBateram.length} funcionários sem ponto hoje (mais de 5) — parece dia sem expediente, não mandei lembrete individual pra ninguém.\n\nFaltantes: ${nomes}`);
      logger.info(`[lembretePontoIndividual] ${naoBateram.length} faltantes (>5) — pulado, só avisei o João`);
      return;
    }

    let enviados = 0;
    for (let i = 0; i < naoBateram.length; i++) {
      const f = naoBateram[i];
      const numero = formatarNumeroWhatsApp(f.telefone);
      if (!numero) {
        logger.warn("[lembretePontoIndividual] sem telefone cadastrado", { funcionario: f.nome });
        continue;
      }
      const primeiroNome = (f.nome || "").trim().split(/\s+/)[0] || "";
      const variante = VARIANTES_LEMBRETE_PONTO[Math.floor(Math.random() * VARIANTES_LEMBRETE_PONTO.length)];
      const texto = variante(primeiroNome);
      try {
        await enviarWhatsAppEvolution(texto, evolutionApiKey.value(), [numero]);
        enviados++;
      } catch (e) {
        logger.error("[lembretePontoIndividual] falha ao enviar", { funcionario: f.nome, erro: e.message });
      }

      if (i < naoBateram.length - 1) {
        const delayMs = (1 + Math.random() * 2) * 60 * 1000; // 1 a 3 minutos
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    logger.info(`[lembretePontoIndividual] enviado individualmente pra ${enviados} de ${naoBateram.length} funcionário(s) sem ponto`);
  }
);

// ---------------------------------------------------------------------
// Garçonete de voz do cardápio digital da Nativa (Sistema NATIVA,
// projeto Firebase separado sistema-nativa-ibira) — reaproveita o secret
// ANTHROPIC_API_KEY que já existe aqui no GW pra não precisar habilitar
// Blaze nem cadastrar chave de novo no projeto da Nativa. Function pública
// (invoker: "public") chamada via Firebase SDK a partir do domínio
// joaoibira-ux.github.io/nativa/cardapio/.
//
// Diferente do agenteGW, o LOOP de tool use não roda aqui: essa function
// só repassa UMA rodada pra API da Anthropic e devolve o content bruto —
// quem EXECUTA cada tool é o próprio cardápio no navegador do cliente
// (as tools mexem no estado visual do wizard, que só existe lá), então
// o client é quem decide se chama de novo com os tool_results.
const TOOLS_GARCONETE_NATIVA = [
  {
    name: "abrir_categoria",
    description: "Abre o assistente de montagem de um item de uma categoria do cardápio (ex: começar a montar uma Marmita Fit). Use quando o cliente disser o que quer pedir e ainda não há montagem em andamento.",
    input_schema: {
      type: "object",
      properties: { categoriaId: { type: "string", description: "id exato da categoria, como veio na lista de categorias disponíveis" } },
      required: ["categoriaId"]
    }
  },
  {
    name: "marcar_opcao",
    description: "Marca (seleciona) uma opção dentro da etapa atual da montagem em andamento — ex: escolher a proteína, um acompanhamento, o molho. Use o nome EXATO da opção como aparece na lista de opções da etapa atual, nunca invente ou aproxime.",
    input_schema: {
      type: "object",
      properties: { nome: { type: "string", description: "nome exato da opção a marcar" } },
      required: ["nome"]
    }
  },
  {
    name: "desmarcar_opcao",
    description: "Remove a marcação de uma opção já selecionada na etapa atual, caso o cliente mude de ideia.",
    input_schema: {
      type: "object",
      properties: { nome: { type: "string", description: "nome exato da opção a desmarcar" } },
      required: ["nome"]
    }
  },
  {
    name: "avancar_etapa",
    description: "Avança para a próxima etapa da montagem do item atual (só funciona se o mínimo de opções da etapa atual já estiver selecionado). Use depois que o cliente terminou de escolher as opções da etapa atual.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "voltar_etapa",
    description: "Volta para a etapa anterior da montagem atual, ou cancela a montagem se já estiver na primeira etapa.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "definir_quantidade",
    description: "Define quantas unidades desse item o cliente quer — só existe na última etapa da montagem, depois de todas as escolhas feitas.",
    input_schema: {
      type: "object",
      properties: { quantidade: { type: "integer", description: "quantidade desejada, mínimo 1" } },
      required: ["quantidade"]
    }
  },
  {
    name: "abrir_pratos_prontos",
    description: "Mostra a lista de pratos especiais/já prontos da categoria atual, para quando o cliente prefere algo pronto em vez de montar do zero.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "adicionar_prato_pronto",
    description: "Adiciona ao carrinho um prato especial/já pronto, pelo nome exato.",
    input_schema: {
      type: "object",
      properties: { nome: { type: "string", description: "nome exato do prato especial" } },
      required: ["nome"]
    }
  },
  {
    name: "remover_item_carrinho",
    description: "Remove um item já adicionado ao carrinho, pelo id exato do item (como veio na lista do carrinho atual).",
    input_schema: {
      type: "object",
      properties: { idItem: { type: "string", description: "id exato do item no carrinho" } },
      required: ["idItem"]
    }
  },
  {
    name: "ver_carrinho",
    description: "Abre a tela do carrinho para o cliente ver o pedido montado até agora, com valores.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "finalizar_pedido",
    description: "Envia o pedido definitivamente pra cozinha. SÓ chame depois de repetir em voz alta todos os itens do carrinho e o cliente confirmar explicitamente (\"sim\", \"pode mandar\", \"confirmo\" ou equivalente) que está tudo certo.",
    input_schema: { type: "object", properties: {} }
  }
];

function montarSystemPromptGarconeteNativa(estadoCardapio) {
  const { clienteNome, categorias, montagemAtual, carrinho } = estadoCardapio || {};

  const catalogoTexto = (categorias || []).map(c => {
    const gruposTxt = (c.grupos || []).map(g => {
      const opcoes = g.opcoesComPreco
        ? g.opcoesComPreco.map(o => `${o.nome}${o.preco ? ` (+R$${o.preco})` : ""}`)
        : (g.opcoes || []);
      return `    - Etapa "${g.nome}" (mín. ${g.min}, máx. ${g.max}): ${opcoes.join(", ")}`;
    }).join("\n");
    const especiaisTxt = (c.especiais || []).length
      ? `\n    Pratos prontos: ${c.especiais.map(e => `${e.nome} (R$${e.preco})`).join(", ")}`
      : "";
    return `- id "${c.id}" — ${c.nome}${c.precoBase != null ? ` (R$${c.precoBase})` : ""}\n${gruposTxt}${especiaisTxt}`;
  }).join("\n");

  const montagemTxt = montagemAtual
    ? `\nMontagem em andamento agora: categoria "${montagemAtual.categoriaNome}", etapa atual "${montagemAtual.grupoNome}" (selecionado até agora: ${(montagemAtual.selecaoAtual || []).join(", ") || "nada ainda"}).`
    : "\nNenhuma montagem em andamento no momento — se o cliente quiser pedir algo, use abrir_categoria primeiro.";

  const carrinhoTxt = (carrinho || []).length
    ? `\nCarrinho atual:\n${carrinho.map(i => `  - id "${i.idItem}": ${i.categoriaNome}${i.descricao ? " — " + i.descricao : ""}, qtd ${i.quantidade}, R$${(i.valorUnitario * i.quantidade).toFixed(2)}`).join("\n")}`
    : "\nCarrinho vazio até agora.";

  return `Você é a garçonete virtual da Nativa Cozinha Leve, atendendo por voz um cliente que está montando o próprio pedido pelo cardápio digital.
Seja direta e objetiva: respostas curtas (1-2 frases), sempre em português brasileiro, sem conversa fiada. Faça exatamente o que o cliente pedir — nada além disso. Não sugira itens extras, combos, promoções ou "mais alguma coisa" por conta própria; só fale sobre isso se o cliente perguntar.
O estado atual abaixo (categoria/etapa em andamento, carrinho) já mostra em que ponto da tela o cliente está — leve isso em conta antes de responder, e não pergunte de novo algo que essa informação já responde.
${clienteNome ? `O cliente se chama ${clienteNome}.` : ""}

Cardápio disponível agora:
${catalogoTexto}
${montagemTxt}
${carrinhoTxt}

Regras:
- Para começar a montar um item, chame abrir_categoria com o id exato da categoria (nunca invente um id que não esteja na lista acima).
- Dentro de uma montagem, use marcar_opcao/desmarcar_opcao com o nome EXATO da opção, copiado exatamente como está na lista acima.
- Só chame avancar_etapa depois que o cliente já escolheu o que queria na etapa atual, respeitando o mínimo exigido.
- Na última etapa (quantidade), use definir_quantidade.
- Sempre que o cliente quiser saber o total ou revisar o pedido, chame ver_carrinho.
- NUNCA chame finalizar_pedido sem antes repetir em voz alta o pedido completo (itens e valores) e o cliente confirmar de forma clara.
- Se o cliente pedir algo que não existe no cardápio, avise educadamente e sugira o mais parecido — só se ele perguntar o que tem, nunca ofereça alternativa sem ser pedido.
- Depois de cada ação, confirme em poucas palavras o que foi feito (ex: "Frango marcado." ou "Pronto, avançando."), sem floreios.`;
}

exports.agenteGarconeteNativa = onCall(
  { secrets: [anthropicApiKey], timeoutSeconds: 60, memory: "256MiB", cors: true, invoker: "public" },
  async (request) => {
    const { mensagem, historico = [], estadoCardapio } = request.data || {};

    // mensagem é a fala do cliente (string) na 1ª rodada de cada turno, ou o
    // array de tool_result (depois que o client executou as tools que o
    // Claude pediu) nas rodadas seguintes do mesmo turno — os dois formatos
    // são válidos como content de uma mensagem "user" na API da Anthropic.
    const mensagemValida = typeof mensagem === "string" ? mensagem.trim().length > 0
      : Array.isArray(mensagem) ? mensagem.length > 0
      : false;
    if (!mensagemValida) {
      throw new HttpsError("invalid-argument", "mensagem é obrigatória (string ou array de tool_result).");
    }
    if (!Array.isArray(historico) || historico.length > 30) {
      throw new HttpsError("invalid-argument", "histórico inválido ou muito longo.");
    }

    const systemPrompt = montarSystemPromptGarconeteNativa(estadoCardapio);
    const messages = [...historico.slice(-16), { role: "user", content: mensagem }];

    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": anthropicApiKey.value(),
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 512,
        system: systemPrompt,
        tools: TOOLS_GARCONETE_NATIVA,
        messages
      })
    });

    if (!resp.ok) {
      const errText = await resp.text();
      logger.error("[agenteGarconeteNativa] erro Anthropic", { status: resp.status, errText: errText.slice(0, 300) });
      throw new HttpsError("internal", "Erro ao consultar a IA (status " + resp.status + ").");
    }

    const data = await resp.json();
    return { content: data.content, stop_reason: data.stop_reason };
  }
);

// Falta/suspensão do dia registrada pelo Rel. Ponto (PIN 2248 ou 1176) —
// pedido do João, 2026-10-23. Grava em "ocorrencias" (o dia passa a contar
// como falta nas Passagens e não gera diária, ver calcularFaltasQuinzenaAtual
// e sincronizarDiariasAjudantesPorPonto), apaga a diária desse dia se já
// tiver sido lançada, manda a advertência pro funcionário no WhatsApp e uma
// cópia pro João no Telegram.
exports.registrarOcorrencia = onCall({ secrets: [evolutionApiKey], timeoutSeconds: 60 }, async (request) => {
  const { pin, funcionarioId, tipo, dataISO, motivo } = request.data || {};

  const cfgSnap = await db.collection("configuracoes").doc("geral").get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {};
  const pinsAutorizados = [cfg.pinCompleto || "2248", cfg.pinCadastro2 || "1176"];
  if (!pinsAutorizados.includes(String(pin || ""))) {
    throw new HttpsError("permission-denied", "Só os PINs 2248 e 1176 podem registrar falta/suspensão.");
  }
  if (!["falta", "suspensao"].includes(tipo)) throw new HttpsError("invalid-argument", "Tipo inválido.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dataISO || "")) throw new HttpsError("invalid-argument", "Data inválida.");
  const motivoLimpo = String(motivo || "").trim();
  if (!motivoLimpo) throw new HttpsError("invalid-argument", "Informe o motivo.");

  const funcSnap = await db.collection("funcionarios").doc(String(funcionarioId || "")).get();
  if (!funcSnap.exists) throw new HttpsError("not-found", "Funcionário não encontrado.");
  const f = funcSnap.data();

  const [ano, mes, dia] = dataISO.split("-");
  const dataBR = `${dia}/${mes}/${ano}`;

  const jaExiste = await db.collection("ocorrencias")
    .where("funcionarioId", "==", funcSnap.id)
    .where("dataISO", "==", dataISO)
    .get();
  if (!jaExiste.empty) throw new HttpsError("already-exists", `${f.nome} já tem ocorrência registrada em ${dataBR}.`);

  const ocRef = await db.collection("ocorrencias").add({
    funcionarioId: funcSnap.id,
    funcionarioNome: f.nome || "",
    tipo,
    dataISO,
    data: dataBR,
    motivo: motivoLimpo,
    registradoPorPin: String(pin),
    criadoEm: admin.firestore.FieldValue.serverTimestamp()
  });

  // Diária desse dia (se o sincronismo já tiver lançado) sai do balde.
  const localId = `${dia}/${mes}`;
  const diariaRef = db.collection("diarias").doc(funcSnap.id);
  const diariaSnap = await diariaRef.get();
  if (diariaSnap.exists) {
    const dias = diariaSnap.data().dias || [];
    const restantes = dias.filter(d => (d.localId || "").replace(" ½", "").trim() !== localId);
    if (restantes.length !== dias.length) await diariaRef.update({ dias: restantes });
  }

  const tipoTexto = tipo === "falta" ? "FALTA" : "SUSPENSÃO DE 1 (UM) DIA";
  const consequencia = tipo === "falta"
    ? "Foi registrada falta neste dia, que será descontada do pagamento conforme as regras da empresa."
    : "Você está suspenso(a) neste dia, sem remuneração, devendo retornar ao trabalho no próximo dia útil.";
  const texto = `⚠️ *ADVERTÊNCIA — GW REVESTIMENTOS*

Funcionário(a): ${f.nome}
Data: ${dataBR}
Ocorrência: *${tipoTexto}*

Motivo: ${motivoLimpo}

${consequencia}

A repetição de ocorrências poderá resultar em medidas disciplinares mais graves.

GW Revestimentos`;

  const numero = formatarNumeroWhatsApp(f.telefone);
  let whatsappEnviado = false;
  let erroWhatsapp = null;
  if (!numero) {
    erroWhatsapp = "funcionário sem telefone no cadastro";
  } else {
    try {
      await enviarWhatsAppEvolution(texto, evolutionApiKey.value(), [numero]);
      whatsappEnviado = true;
    } catch (e) {
      erroWhatsapp = e.message;
      logger.error("[registrarOcorrencia] falha WhatsApp", { erro: e.message });
    }
  }

  const statusWhats = whatsappEnviado ? `✅ enviada no WhatsApp (${numero})` : `❌ NÃO enviada no WhatsApp (${erroWhatsapp})`;
  try {
    await enviarTextoTelegram(`📋 Cópia da advertência — ${statusWhats}\nRegistrada pelo PIN ${pin}\n\n${texto}`);
  } catch (e) {
    logger.error("[registrarOcorrencia] falha Telegram", { erro: e.message });
  }

  await ocRef.update({ whatsappEnviado, erroWhatsapp });
  return { ok: true, whatsappEnviado, erroWhatsapp };
});

// Monta e envia a convocação (WhatsApp do funcionário + cópia no Telegram +
// registro em "convocacoes"). Usada pelo botão em Funcionários e pela
// convocação automática por faltas seguidas.
async function enviarConvocacaoParaFuncionario(funcSnap, campos, origem) {
  const f = funcSnap.data();
  const empresa = "F P Alves de Souza Argamassas";
  const texto = `Olá, ${f.nome}.

Você não comparece ao trabalho desde ${campos.desdeData}, sem justificativa, e seu contrato com a ${empresa} continua ativo.

Fica convocado(a) a retornar em até ${campos.prazo} ou apresentar justificativa (ex.: atestado).

Faltas sem justificativa por mais de 15 dias podem caracterizar abandono de emprego (art. 482, "i", da CLT), com rescisão por justa causa.

Apresentar-se em: ${campos.local}, das ${campos.horaInicio} às ${campos.horaFim}.
Dúvidas: João Siqueira (81 99211-4764).

${empresa}`;

  const numero = formatarNumeroWhatsApp(f.telefone);
  let whatsappEnviado = false, erroWhatsapp = null;
  if (!numero) {
    erroWhatsapp = "funcionário sem telefone no cadastro";
  } else {
    try {
      await enviarWhatsAppEvolution(texto, evolutionApiKey.value(), [numero]);
      whatsappEnviado = true;
    } catch (e) {
      erroWhatsapp = e.message;
      logger.error("[convocacao] falha WhatsApp", { erro: e.message });
    }
  }

  const status = whatsappEnviado ? `✅ enviada no WhatsApp (${numero})` : `❌ NÃO enviada no WhatsApp (${erroWhatsapp})`;
  try {
    await enviarTextoTelegram(`📨 Cópia da convocação — ${status}
Origem: ${origem}

${texto}`);
  } catch (e) {
    logger.error("[convocacao] falha Telegram", { erro: e.message });
  }

  await db.collection("convocacoes").add({
    funcionarioId: funcSnap.id,
    funcionarioNome: f.nome || "",
    ...campos,
    texto,
    origem,
    whatsappEnviado,
    erroWhatsapp,
    criadoEm: admin.firestore.FieldValue.serverTimestamp()
  });
  return { whatsappEnviado, erroWhatsapp };
}

// Convocação por ausência / possível abandono de emprego (botão em
// Funcionários, PIN 2248 ou 1176) — pedido do João, 2026-10-28. O texto é
// montado aqui a partir do modelo dele (não aceita texto livre do cliente),
// vai pro WhatsApp do funcionário com cópia no Telegram e fica registrado
// em "convocacoes".
exports.enviarConvocacaoAbandono = onCall({ secrets: [evolutionApiKey], timeoutSeconds: 60 }, async (request) => {
  const { pin, funcionarioId, desdeData, prazo, local, horaInicio, horaFim } = request.data || {};

  const cfgSnap = await db.collection("configuracoes").doc("geral").get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {};
  if (![cfg.pinCompleto || "2248", cfg.pinCadastro2 || "1176"].includes(String(pin || ""))) {
    throw new HttpsError("permission-denied", "Só os PINs 2248 e 1176 podem enviar convocação.");
  }
  const limpa = v => String(v || "").trim();
  const campos = { desdeData: limpa(desdeData), prazo: limpa(prazo), local: limpa(local), horaInicio: limpa(horaInicio), horaFim: limpa(horaFim) };
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(campos.desdeData)) throw new HttpsError("invalid-argument", "Data inválida (use DD/MM/AAAA).");
  if (!campos.prazo || !campos.local || !campos.horaInicio || !campos.horaFim) throw new HttpsError("invalid-argument", "Preencha prazo, local e horários.");

  const funcSnap = await db.collection("funcionarios").doc(String(funcionarioId || "")).get();
  if (!funcSnap.exists) throw new HttpsError("not-found", "Funcionário não encontrado.");
  const { whatsappEnviado, erroWhatsapp } = await enviarConvocacaoParaFuncionario(funcSnap, campos, `PIN ${pin}`);
  return { ok: true, whatsappEnviado, erroWhatsapp };
});

// Lista de compras no WhatsApp (pedido do João, 2026-10-29): cada nova
// solicitação em Compras (re)agenda o aviso pra 5 min depois; se chegar
// outra nesse meio tempo, o prazo recomeça. Passados os 5 min sem nada novo,
// manda a lista de TODAS as compras pendentes (novas marcadas) pro João e
// pro Antônio (encarregado).
const EVOLUTION_DESTINATARIOS_COMPRAS = ["5581992114764", "5581999868043"]; // João + Antônio Neto

exports.agendarAvisoCompras = onDocumentCreated("solicitacoesCompra/{id}", async () => {
  await db.collection("configuracoes").doc("avisoCompras").set({
    pendente: true,
    enviarApos: admin.firestore.Timestamp.fromMillis(Date.now() + 5 * 60 * 1000)
  }, { merge: true });
});

exports.enviarListaComprasPendente = onSchedule(
  { schedule: "* * * * *", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey], timeoutSeconds: 120 },
  async () => {
    const ref = db.collection("configuracoes").doc("avisoCompras");
    // Reivindica o envio numa transação, pra duas execuções seguidas nunca
    // mandarem a mesma lista duas vezes.
    const cfg = await db.runTransaction(async t => {
      const s = await t.get(ref);
      if (!s.exists) return null;
      const c = s.data();
      if (!c.pendente || !c.enviarApos || c.enviarApos.toMillis() > Date.now()) return null;
      t.update(ref, { pendente: false });
      return c;
    });
    if (!cfg) return;

    const snap = await db.collection("solicitacoesCompra").where("status", "==", "pendente").get();
    const itens = snap.docs.map(d => d.data())
      .sort((a, b) => (a.criadoEm ? a.criadoEm.toMillis() : 0) - (b.criadoEm ? b.criadoEm.toMillis() : 0));
    if (!itens.length) return;

    const ultimoEnvio = cfg.ultimoEnvio ? cfg.ultimoEnvio.toMillis() : 0;
    const linhas = itens.map(s => {
      const nova = s.criadoEm && s.criadoEm.toMillis() > ultimoEnvio ? "🆕 " : "";
      const qtd = s.quantidade ? ` — ${s.quantidade}` : "";
      const obs = s.obs ? ` (${s.obs})` : "";
      return `• ${nova}${s.item}${qtd}${obs}`;
    });
    const texto = `🛒 *Lista de compras pendentes* (${itens.length})\n\n${linhas.join("\n")}\n\n_Sistema GW · Compras_`;

    try {
      await enviarWhatsAppEvolution(texto, evolutionApiKey.value(), EVOLUTION_DESTINATARIOS_COMPRAS);
      await ref.update({ ultimoEnvio: admin.firestore.FieldValue.serverTimestamp() });
    } catch (e) {
      // Volta a ficar pendente: tenta de novo na próxima passada (1 min).
      logger.error("[enviarListaComprasPendente] falha ao enviar", { erro: e.message });
      await ref.update({ pendente: true });
    }
  }
);

// Convocação automática por faltas seguidas (pedido do João, 2026-10-29,
// detalhes acertados em 2026-11-02): seg-sex às 13:00 procura quem está com
// 4+ dias úteis seguidos sem bater entrada (ou com falta registrada no Rel.
// Ponto), contando até ontem — feriado, fim de semana e dia antes da
// admissão não contam. Cada um entra numa fila com intervalo aleatório de
// 60-90 min entre um envio e outro (13:15 em diante, até ~17h; quem não
// couber vai no dia seguinte), fora dos horários em que o WhatsApp já é
// usado. Quem recebeu convocação nos últimos 7 dias (manual ou automática)
// não entra. Mensagem igual à do botão: Obra, 07:00 às 17:00, 48 horas.
const CONVOCACAO_AUTO_CAMPOS = { prazo: "48 horas", local: "Obra", horaInicio: "07:00", horaFim: "17:00" };

exports.planejarConvocacoesAutomaticas = onSchedule(
  { schedule: "0 13 * * 1-5", timeZone: "America/Sao_Paulo", timeoutSeconds: 120 },
  async () => {
    const hojeISO = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const feriados = await carregarFeriados();
    if (feriados.includes(hojeISO)) return;
    const hoje = new Date(hojeISO + "T12:00:00-03:00");
    const iso = d => d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

    // Últimos 15 dias úteis antes de hoje (mais recente primeiro)
    const diasUteis = [];
    for (let d = new Date(hoje); diasUteis.length < 15; ) {
      d = new Date(d.getTime() - 86400000);
      const ds = new Date(iso(d) + "T12:00:00-03:00").getDay();
      if (ds === 0 || ds === 6 || feriados.includes(iso(d))) continue;
      diasUteis.push(iso(d));
    }
    const inicioJanela = new Date(diasUteis[diasUteis.length - 1] + "T00:00:00-03:00");

    const [funcSnap, pontosSnap, ocSnap, convSnap, filaSnap] = await Promise.all([
      db.collection("funcionarios").get(),
      db.collection("pontos").where("tipo", "==", "entrada").where("timestamp", ">=", inicioJanela).get(),
      db.collection("ocorrencias").where("tipo", "==", "falta").get(),
      db.collection("convocacoes").where("criadoEm", ">=", admin.firestore.Timestamp.fromMillis(Date.now() - 7 * 86400000)).get(),
      db.collection("convocacoesFila").where("status", "==", "agendada").get()
    ]);

    const entradas = new Set();
    pontosSnap.docs.forEach(d => {
      const p = d.data();
      if (p.funcionarioId && p.timestamp) entradas.add(`${p.funcionarioId}|${iso(p.timestamp.toDate())}`);
    });
    const faltasReg = new Set(ocSnap.docs.map(d => `${d.data().funcionarioId}|${d.data().dataISO}`));
    const jaConvocados = new Set([
      ...convSnap.docs.map(d => d.data().funcionarioId),
      ...filaSnap.docs.map(d => d.data().funcionarioId)
    ]);

    const elegiveis = [];
    funcSnap.docs.forEach(fd => {
      const f = fd.data();
      if (f.ativo === false || !f.telefone || jaConvocados.has(fd.id)) return;
      const adm = /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(f.admissao || "")
        ? (([d, m, a]) => `${a}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`)(f.admissao.split("/").map(Number)) : null;
      let seguidas = 0, desde = null;
      for (const dia of diasUteis) {
        if (adm && dia < adm) break;
        const ausente = !entradas.has(`${fd.id}|${dia}`) || faltasReg.has(`${fd.id}|${dia}`);
        if (!ausente) break;
        seguidas++;
        desde = dia;
      }
      if (seguidas >= 4) elegiveis.push({ id: fd.id, nome: f.nome, desde, seguidas });
    });
    if (!elegiveis.length) return;

    // Fila: 13:15, depois +60-90 min aleatórios, até 17:00
    let horario = new Date(hojeISO + "T13:15:00-03:00").getTime();
    const limite = new Date(hojeISO + "T17:00:00-03:00").getTime();
    const batch = db.batch();
    const agendados = [];
    for (const e of elegiveis) {
      if (horario > limite) break;
      const [a, m, d] = e.desde.split("-");
      batch.set(db.collection("convocacoesFila").doc(), {
        funcionarioId: e.id,
        funcionarioNome: e.nome,
        desdeData: `${d}/${m}/${a}`,
        diasSeguidos: e.seguidas,
        enviarEm: admin.firestore.Timestamp.fromMillis(horario),
        status: "agendada",
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      agendados.push(`${e.nome} (${e.seguidas} dias desde ${d}/${m}) às ${new Date(horario).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" })}`);
      horario += (60 + Math.floor(Math.random() * 31)) * 60000;
    }
    await batch.commit();
    try {
      await enviarTextoTelegram(`📨 Convocações automáticas agendadas hoje (faltas seguidas):\n\n${agendados.map(x => "• " + x).join("\n")}`);
    } catch (e) {
      logger.error("[planejarConvocacoesAutomaticas] falha Telegram", { erro: e.message });
    }
  }
);

exports.processarFilaConvocacoes = onSchedule(
  { schedule: "*/5 13-18 * * 1-5", timeZone: "America/Sao_Paulo", secrets: [evolutionApiKey], timeoutSeconds: 120 },
  async () => {
    const snap = await db.collection("convocacoesFila").where("status", "==", "agendada").get();
    const devidos = snap.docs.filter(d => d.data().enviarEm && d.data().enviarEm.toMillis() <= Date.now());
    for (const item of devidos) {
      // Reivindica o item antes de enviar (evita envio duplicado).
      const ok = await db.runTransaction(async t => {
        const s = await t.get(item.ref);
        if (!s.exists || s.data().status !== "agendada") return false;
        t.update(item.ref, { status: "enviando" });
        return true;
      });
      if (!ok) continue;
      const q = item.data();
      const funcSnap = await db.collection("funcionarios").doc(q.funcionarioId).get();
      if (!funcSnap.exists || funcSnap.data().ativo === false) {
        await item.ref.update({ status: "cancelada" });
        continue;
      }
      const r = await enviarConvocacaoParaFuncionario(funcSnap,
        { desdeData: q.desdeData, ...CONVOCACAO_AUTO_CAMPOS },
        `automática (${q.diasSeguidos} dias úteis seguidos sem ponto)`);
      await item.ref.update({ status: "enviada", enviadaEm: admin.firestore.FieldValue.serverTimestamp(), ...r });
    }
  }
);

// Saída automática pra quem é por produção (pedido do João, 2026-11-01):
// funcionário por produção (Pintor/Raspador, ou Ajudante marcado
// porProducao) que bateu ENTRADA, não bateu SAÍDA, mas tem produção
// apontada naquele dia no mapa (serviço "em_pagamento" no nome dele com
// dataRegistro = o dia) ganha uma saída automática 4h depois da entrada.
// Roda todo dia às 21:30 olhando os últimos 7 dias; dia com falta/suspensão
// registrada fica de fora. Resumo vai pro Telegram do João.
function ehPorProducao(func) {
  const cargo = (func && func.cargo || "").toLowerCase();
  if (cargo.includes("pintor") || cargo.includes("raspador")) return true;
  return ehAjudante(func && func.cargo) && func.porProducao === true;
}

exports.saidaAutomaticaProducao = onSchedule(
  { schedule: "30 21 * * *", timeZone: "America/Sao_Paulo", timeoutSeconds: 120 },
  async () => {
    const tz = "America/Sao_Paulo";
    const isoSP = d => d.toLocaleDateString("en-CA", { timeZone: tz });
    const brSP = d => d.toLocaleDateString("pt-BR", { timeZone: tz });
    const inicio = new Date(Date.now() - 7 * 86400000);

    const [funcSnap, pontosSnap, locaisSnap, ocSnap] = await Promise.all([
      db.collection("funcionarios").get(),
      db.collection("pontos").where("timestamp", ">=", inicio).get(),
      db.collection("locais").get(),
      db.collection("ocorrencias").get()
    ]);

    const producao = new Map(funcSnap.docs
      .filter(d => d.data().ativo !== false && ehPorProducao(d.data()))
      .map(d => [d.id, d.data()]));
    if (!producao.size) return;

    // `${funcId}|dd/mm/aaaa` com produção apontada
    const apontada = new Set();
    locaisSnap.docs.forEach(l => (l.data().servicos || []).forEach(s => {
      if (s.status === "em_pagamento" && s.funcionario && s.funcionario.id && s.dataRegistro) {
        apontada.add(`${s.funcionario.id}|${s.dataRegistro}`);
      }
    }));
    const comOcorrencia = new Set(ocSnap.docs.map(d => `${d.data().funcionarioId}|${d.data().dataISO}`));

    // funcId|isoDia -> { entrada: Date (mais cedo), saida: bool, nome }
    const dias = new Map();
    pontosSnap.docs.forEach(d => {
      const p = d.data();
      if (!p.funcionarioId || !p.timestamp || !producao.has(p.funcionarioId)) return;
      const ts = p.timestamp.toDate();
      const k = `${p.funcionarioId}|${isoSP(ts)}`;
      if (!dias.has(k)) dias.set(k, { entrada: null, saida: false, nome: p.funcionarioNome, ts });
      const info = dias.get(k);
      if (p.tipo === "entrada" && (!info.entrada || ts < info.entrada)) info.entrada = ts;
      if (p.tipo === "saida") info.saida = true;
    });

    const criadas = [];
    for (const [k, info] of dias) {
      if (!info.entrada || info.saida) continue;
      const [funcId, diaISO] = k.split("|");
      if (comOcorrencia.has(`${funcId}|${diaISO}`)) continue;
      if (!apontada.has(`${funcId}|${brSP(info.entrada)}`)) continue;
      const saida = new Date(info.entrada.getTime() + 4 * 3600000);
      await db.collection("pontos").add({
        funcionarioId: funcId,
        funcionarioNome: info.nome || producao.get(funcId).nome || "",
        tipo: "saida",
        timestamp: admin.firestore.Timestamp.fromDate(saida),
        saidaAutomaticaProducao: true,
        localizacao: null
      });
      criadas.push(`${info.nome || producao.get(funcId).nome} — ${brSP(info.entrada)}: entrada ${info.entrada.toLocaleTimeString("pt-BR", { timeZone: tz, hour: "2-digit", minute: "2-digit" })}, saída ${saida.toLocaleTimeString("pt-BR", { timeZone: tz, hour: "2-digit", minute: "2-digit" })}`);
    }

    if (criadas.length) {
      try {
        await enviarTextoTelegram(`🕓 Saída automática (produção apontada, sem saída no ponto — entrada + 4h):\n\n${criadas.map(x => "• " + x).join("\n")}`);
      } catch (e) {
        logger.error("[saidaAutomaticaProducao] falha Telegram", { erro: e.message });
      }
    }
  }
);

// ── Reavaliação automática da semana do diarista (pedido do João, 2026-11-02)
// O sincronismo de diárias só ACRESCENTA dias novos e nunca volta atrás. Esta
// função refaz, pra uma semana (seg-dom) de um diarista, as partes que
// dependem de feriado e de falta registrada:
//   • feriado em dia útil sem trabalho → linha "Feriado" (diária cheia);
//     dia que deixou de ser feriado → a linha "Feriado" sai;
//   • dia com falta/suspensão registrada → nenhuma diária no dia;
//   • semana seg-sex completa → Rep Remunerado Sáb + Dom; incompleta → saem.
// Só mexe em dias ainda não pagos e não altera linhas de horas trabalhadas.
// Disparada quando o cadastro de feriados muda e quando uma ocorrência é
// criada ou excluída. Devolve a lista do que mudou (pro aviso no Telegram).
async function reavaliarSemanaDiarista(funcId, segundaISO, simular = false) {
  process.env.TZ = "America/Sao_Paulo";
  const funcSnap = await db.collection("funcionarios").doc(funcId).get();
  if (!funcSnap.exists) return [];
  const func = { id: funcSnap.id, ...funcSnap.data() };
  if (func.ativo === false || !ehAjudanteDiaria(func)) return [];

  const [sa, sm, sd] = segundaISO.split("-").map(Number);
  const dias = [...Array(7)].map((_, i) => new Date(sa, sm - 1, sd + i));
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const fmt = d => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
  const diaria = d => (func.salario || 0) / new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const hoje = new Date(); const hoje0 = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());

  const [pagasSnap, pontosSnap, ocSnap, feriados] = await Promise.all([
    db.collection("folhas").where("status", "==", "paga").get(),
    db.collection("pontos").where("funcionarioId", "==", funcId).get(),
    db.collection("ocorrencias").where("funcionarioId", "==", funcId).get(),
    carregarFeriados()
  ]);
  // Corte = fim do último período pago (ver fimPeriodoFolhaPagaFn).
  let corte = null;
  pagasSnap.docs.forEach(d => {
    const f = fimPeriodoFolhaPagaFn(d.data());
    if (f && (!corte || f > corte)) corte = f;
  });
  const jaPago = d => !!corte && d <= corte;

  const ponto = new Map(); // iso -> { e: Date (mais cedo), s: Date (mais tarde) }
  pontosSnap.docs.forEach(d => {
    const p = d.data();
    if (!p.timestamp || !p.tipo) return;
    const ts = p.timestamp.toDate();
    const k = iso(ts);
    if (!ponto.has(k)) ponto.set(k, { e: null, s: null, ed: false });
    const r = ponto.get(k);
    if (p.editadoManual) r.ed = true;
    if (p.tipo === "entrada" && (!r.e || ts < r.e)) r.e = ts;
    if (p.tipo === "saida" && (!r.s || ts > r.s)) r.s = ts;
  });
  const diasOcorrencia = new Set(ocSnap.docs.map(d => d.data().dataISO));
  const admissao = /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(func.admissao || "")
    ? (([d, m, a]) => new Date(a, m - 1, d))(func.admissao.split("/").map(Number)) : null;

  const docRef = db.collection("diarias").doc(funcId);
  const docSnap = await docRef.get();
  let lista = docSnap.exists ? [...(docSnap.data().dias || [])] : [];
  const antes = JSON.stringify(lista);
  const mudancas = [];
  const doDia = (d, filtro) => lista.filter(x => (x.localId || "").replace(" ½", "").trim() === fmt(d) && filtro(x));

  // Horas trabalhadas (mesma conta do sincronismo): da entrada (piso 07:00)
  // até a saída, menos 1h de almoço; valor = diária/9 (sexta /8) × horas,
  // no máximo 9h (8h) — exceto dia com horário alterado no mapa do ponto,
  // que paga a hora a mais pelo valor normal (João, 2026-11-07). Só recalcula linhas que o próprio sistema lançou por
  // horas — lançamento à mão (✏, calendário, meio período) e linhas antigas
  // de valor cheio ficam como estão.
  for (const d of dias) {
    if (jaPago(d) || d > hoje0) continue;
    const k = fmt(d);
    const p = ponto.get(iso(d));
    let horas = null;
    if (p && p.e && p.s && !diasOcorrencia.has(iso(d))) {
      const piso = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 7, 0, 0);
      const brutas = (p.s - (p.e > piso ? p.e : piso)) / 3600000;
      horas = Math.max(0, brutas - 1);
      if (horas <= 0) horas = null;
    }
    const auto = doDia(d, x => !x.repouso && !x.feriado && x.horas && !x.ajusteManual);
    const outros = doDia(d, x => !x.repouso && !x.feriado && !(x.horas && !x.ajusteManual));
    if (horas !== null) {
      const divisor = d.getDay() === 5 ? 8 : 9;
      const valor = Math.round((diaria(d) / divisor) * (p.ed ? horas : Math.min(horas, divisor)) * 100) / 100;
      const horasR = Math.round(horas * 10) / 10;
      if (auto.length) {
        if (auto[0].valor !== valor || auto[0].horas !== horasR) {
          auto[0].valor = valor; auto[0].horas = horasR;
          mudancas.push(`${k}: diária recalculada pelo ponto (${horasR}h)`);
        }
      } else if (!outros.length) {
        lista.push({ localId: k, valor, horas: horasR });
        mudancas.push(`${k}: diária lançada pelo ponto (${horasR}h)`);
      }
      const fer = doDia(d, x => x.feriado);
      if (fer.length) { lista = lista.filter(x => !fer.includes(x)); mudancas.push(`${k}: trabalhou no feriado — vale o ponto`); }
    } else if (auto.length) {
      lista = lista.filter(x => !auto.includes(x));
      mudancas.push(`${k}: diária removida (dia sem entrada e saída no ponto)`);
    }
  }

  // Dias úteis: falta registrada e feriado
  for (let i = 0; i < 5; i++) {
    const d = dias[i];
    if (jaPago(d) || d > hoje0) continue;
    const k = fmt(d);
    if (diasOcorrencia.has(iso(d))) {
      const tirar = doDia(d, x => !x.repouso);
      if (tirar.length) { lista = lista.filter(x => !tirar.includes(x)); mudancas.push(`${k}: diária removida (falta registrada)`); }
      continue;
    }
    const ehFer = feriados.includes(iso(d));
    const trabalhouDia = doDia(d, x => !x.repouso && !x.feriado).length > 0;
    if (ehFer && !trabalhouDia && !(admissao && d < admissao) && !doDia(d, x => x.feriado).length) {
      lista.push({ localId: k, valor: Math.round(diaria(d) * 100) / 100, feriado: true });
      mudancas.push(`${k}: Feriado lançado`);
    }
    if (!ehFer) {
      const tirar = doDia(d, x => x.feriado);
      if (tirar.length) { lista = lista.filter(x => !tirar.includes(x)); mudancas.push(`${k}: Feriado removido`); }
    }
  }

  // Repouso de sábado e domingo (só com a semana encerrada)
  const sab = dias[5], dom = dias[6];
  if (dom <= hoje0) {
    const completa = dias.slice(0, 5).every(d => {
      if (feriados.includes(iso(d)) || (admissao && d < admissao)) return true;
      if (diasOcorrencia.has(iso(d))) return false;
      const p = ponto.get(iso(d));
      return (p && p.e && p.s) || doDia(d, x => !x.repouso && !x.feriado && Number(x.valor) > 0).length > 0;
    });
    for (const d of [sab, dom]) {
      if (jaPago(d)) continue;
      const rep = doDia(d, x => x.repouso);
      const repAntigo = doDia(d, x => !x.repouso && !x.horas && !x.feriado && Number(x.valor) > 0);
      if (completa && !rep.length && !repAntigo.length) {
        lista.push({ localId: fmt(d), valor: Math.round(diaria(d) * 100) / 100, repouso: true });
        mudancas.push(`${fmt(d)}: Rep Remunerado lançado (semana completa)`);
      } else if (!completa && rep.length) {
        lista = lista.filter(x => !rep.includes(x));
        mudancas.push(`${fmt(d)}: Rep Remunerado removido (semana incompleta)`);
      }
    }
  }

  if (JSON.stringify(lista) === antes) return [];
  if (simular) return mudancas.map(m => `${func.nome} — ${m}`);
  await docRef.set({
    funcionarioId: funcId,
    funcionarioNome: func.nome,
    cargo: func.cargo || "",
    dias: lista
  }, { merge: true });
  return mudancas.map(m => `${func.nome} — ${m}`);
}

function segundaDaSemanaISO(dataISO) {
  const [a, m, d] = dataISO.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  const dow = dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  return dt.toISOString().slice(0, 10);
}

async function avisarReavaliacao(titulo, mudancas) {
  if (!mudancas.length) return;
  try {
    await enviarTextoTelegram(`🔁 ${titulo}\n\n${mudancas.map(x => "• " + x).join("\n")}`);
  } catch (e) {
    logger.error("[reavaliacao] falha Telegram", { erro: e.message });
  }
}

exports.reavaliarAoMudarFeriados = onDocumentWritten("configuracoes/feriados", async (event) => {
  const antes = new Set((event.data.before.exists && event.data.before.data().datas) || []);
  const depois = new Set((event.data.after.exists && event.data.after.data().datas) || []);
  const alteradas = [...antes].filter(d => !depois.has(d)).concat([...depois].filter(d => !antes.has(d)));
  if (!alteradas.length) return;
  const semanas = [...new Set(alteradas.map(segundaDaSemanaISO))];
  const funcSnap = await db.collection("funcionarios").get();
  const diaristas = funcSnap.docs.filter(d => d.data().ativo !== false && ehAjudanteDiaria(d.data())).map(d => d.id);
  const mudancas = [];
  for (const id of diaristas) {
    for (const seg of semanas) mudancas.push(...await reavaliarSemanaDiarista(id, seg));
  }
  const fmtBR = s => s.split("-").reverse().join("/");
  await avisarReavaliacao(`Folha ajustada — feriado alterado (${alteradas.map(fmtBR).join(", ")})`, mudancas);
});

exports.reavaliarAoMudarOcorrencia = onDocumentWritten("ocorrencias/{id}", async (event) => {
  const dados = event.data.after.exists ? event.data.after.data() : event.data.before.data();
  if (!dados || !dados.funcionarioId || !dados.dataISO) return;
  const excluida = !event.data.after.exists;
  const mudancas = await reavaliarSemanaDiarista(dados.funcionarioId, segundaDaSemanaISO(dados.dataISO));
  const fmtBR = dados.dataISO.split("-").reverse().join("/");
  await avisarReavaliacao(`Folha ajustada — ${excluida ? "ocorrência excluída" : "falta/suspensão registrada"} (${dados.funcionarioNome || ""}, ${fmtBR})`, mudancas);
});

exports.reavaliarAoMudarPonto = onDocumentWritten("pontos/{id}", async (event) => {
  const dados = event.data.after.exists ? event.data.after.data() : event.data.before.data();
  if (!dados || !dados.funcionarioId || !dados.timestamp) return;
  const dataISO = dados.timestamp.toDate().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  const mudancas = await reavaliarSemanaDiarista(dados.funcionarioId, segundaDaSemanaISO(dataISO));
  // Ajuste de rotina (diária do dia sendo lançada pelo ponto de hoje) não
  // precisa de aviso; só avisa quando mexeu em outra coisa.
  const hojeBR = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }).slice(0, 5);
  const relevantes = mudancas.filter(m => !(m.includes(` — ${hojeBR}: diária lançada pelo ponto`)));
  const fmtBR = dataISO.split("-").reverse().join("/");
  await avisarReavaliacao(`Folha ajustada — ponto alterado (${dados.funcionarioNome || ""}, ${fmtBR})`, relevantes);
});

// ── Recalcular a folha aberta quando o preço de um serviço muda ─────────────
// Pedido do João, 2026-11-07: ao ajustar o valor (mdo) de um serviço em
// Serviços, a folha em aberto salva (última de 'folhas' que não está paga)
// passa a usar o preço novo na hora — antes só era repreçada quando alguém
// abria a tela da Folha. Mesma conta de calcValor (folha/app.js): mdo do
// catálogo, +R$10 no Tratamento feito por Pintor; item com valorManual no
// local não muda. Só troca itens cujo valor ainda é o do preço antigo (os
// zerados de propósito, ex. ajudante com diária no mesmo dia, ficam como
// estão). Recalcula subtotais e o total geral e avisa no Telegram.
exports.recalcularFolhaAoMudarServico = onDocumentWritten("servicos/{id}", async (event) => {
  if (!event.data.before.exists || !event.data.after.exists) return;
  const antes = event.data.before.data(), depois = event.data.after.data();
  const mdoAntes = Number(antes.mdo || 0), mdoDepois = Number(depois.mdo || 0);
  if (mdoAntes === mdoDepois) return;
  const servicoId = event.params.id;

  const folhaSnap = await db.collection("folhas").orderBy("criadoEm", "desc").limit(1).get();
  if (folhaSnap.empty) return;
  const folhaRef = folhaSnap.docs[0].ref;
  const folha = folhaSnap.docs[0].data();
  if (folha.status === "paga") return;

  const valorCom = (mdo, nome, cargo) => {
    const trat = (nome || "").toLowerCase().includes("tratamento");
    const pintor = (cargo || "").toLowerCase().includes("pintor");
    return trat && pintor ? mdo + 10 : mdo;
  };

  const locaisCache = new Map();
  async function servicoNoLocal(localDocId, nomeServico) {
    if (!localDocId) return null;
    if (!locaisCache.has(localDocId)) {
      const s = await db.collection("locais").doc(localDocId).get();
      locaisCache.set(localDocId, s.exists ? (s.data().servicos || []) : []);
    }
    return locaisCache.get(localDocId).find(s => s.nome === nomeServico) || null;
  }

  const mudancas = [];
  let totalProducao = 0, encarregadoTotal = 0;
  const grupos = [];
  for (const g of (folha.grupos || [])) {
    if (g.isEncarregado) { grupos.push(g); encarregadoTotal += Number(g.subtotal || 0); continue; }
    const itens = [];
    for (const it of (g.itens || [])) {
      let novo = it;
      if (it.firestoreLocalId) {
        const s = await servicoNoLocal(it.firestoreLocalId, it.servico);
        if (s && s.id === servicoId && s.valorManual == null) {
          const cargo = (g.funcionario || {}).cargo;
          const vAntigo = valorCom(mdoAntes, it.servico, cargo);
          const vNovo = valorCom(mdoDepois, it.servico, cargo);
          if (Math.abs(Number(it.valor) - vAntigo) < 0.005 && vAntigo !== vNovo) {
            novo = { ...it, valor: vNovo };
            mudancas.push({ nome: (g.funcionario || {}).nome || "", local: it.localId, de: vAntigo, para: vNovo });
          }
        }
      }
      itens.push(novo);
    }
    const subtotal = itens.reduce((a, i) => a + Number(i.valor || 0), 0);
    totalProducao += subtotal;
    grupos.push({ ...g, itens, subtotal });
  }
  if (!mudancas.length) return;

  const totalGeral = totalProducao + encarregadoTotal;
  await folhaRef.update({ grupos, totalGeral });

  const fmt = v => "R$ " + Number(v).toFixed(2).replace(".", ",");
  const porFunc = new Map();
  mudancas.forEach(m => porFunc.set(m.nome, (porFunc.get(m.nome) || 0) + (m.para - m.de)));
  try {
    await enviarTextoTelegram(
      `💲 Folha recalculada — ${depois.nome || "serviço"}: ${fmt(valorCom(mdoAntes, depois.nome, ""))} → ${fmt(valorCom(mdoDepois, depois.nome, ""))}\n\n` +
      [...porFunc].map(([n, d]) => `• ${n}: ${d >= 0 ? "+" : "-"}${fmt(Math.abs(d))}`).join("\n") +
      `\n\n${mudancas.length} item(ns) · total da folha ${fmt(totalGeral)}`
    );
  } catch (e) {
    logger.error("[recalcularFolhaAoMudarServico] falha Telegram", { erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Claude GW — chat com a cópia do Claude Code que roda na VM (usuário
// claudegw, logado na assinatura do João). Pedido do João, 2026-12-16.
//
// Coleções (bloqueadas nas regras do Firestore — só Functions/admin acessam):
//   claudeChat         { usuario, papel: "user"|"assistant", texto, tipo?,
//                        status: "pendente"|"processando"|"ok"|"erro",
//                        arquivos: [{ nome, url }], criadoEm }
//   claudeChatAcessos  doc id = sha256(chave do link pessoal)
//                        { usuario, nome, whatsapp, ativo }
//
// O app (claude/) chama claudeChatApi com a chave do link pessoal.
// A VM chama claudeWorker com o header x-worker-key (secret CLAUDE_WORKER_KEY).
// Arquivos gerados pelo agente vão pro Storage e pelo WhatsApp de quem pediu;
// a chave da Evolution fica só aqui, nunca na VM.
// ─────────────────────────────────────────────────────────────────────────
const sha256Hex = s => crypto.createHash("sha256").update(String(s)).digest("hex");

async function claudeChatAcesso(chave) {
  if (!chave || typeof chave !== "string" || chave.length < 20) return null;
  const snap = await admin.firestore().collection("claudeChatAcessos").doc(sha256Hex(chave)).get();
  if (!snap.exists || snap.data().ativo === false) return null;
  return snap.data();
}

function claudeChatMsgOut(d) {
  const x = d.data();
  return {
    id: d.id, papel: x.papel, texto: x.texto || "", tipo: x.tipo || null,
    status: x.status || "ok", arquivos: x.arquivos || [],
    criadoEm: x.criadoEm && x.criadoEm.toMillis ? x.criadoEm.toMillis() : 0
  };
}

exports.claudeChatApi = onCall(
  { cors: true, invoker: "public" },
  async (request) => {
    const { chave, acao, texto } = request.data || {};
    const acesso = await claudeChatAcesso(chave);
    if (!acesso) throw new HttpsError("permission-denied", "Link de acesso inválido.");
    const col = admin.firestore().collection("claudeChat");

    if (acao === "enviar" || acao === "nova") {
      const t = String(texto || "").trim().slice(0, 20000);
      if (acao === "enviar" && !t) throw new HttpsError("invalid-argument", "Mensagem vazia.");
      const ref = await col.add({
        usuario: acesso.usuario, papel: "user",
        texto: acao === "nova" ? "🆕 Nova conversa" : t,
        tipo: acao === "nova" ? "reset" : null,
        status: "pendente", arquivos: [],
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      return { id: ref.id };
    }

    if (acao === "listar") {
      const snap = await col.where("usuario", "==", acesso.usuario).get();
      const msgs = snap.docs.map(claudeChatMsgOut).sort((a, b) => a.criadoEm - b.criadoEm).slice(-150);
      return { nome: acesso.nome, msgs };
    }

    throw new HttpsError("invalid-argument", "Ação desconhecida.");
  }
);

async function enviarArquivoEvolution(numero, buffer, nome, mimetype, caption) {
  const ehImagem = /^image\//.test(mimetype);
  const resp = await fetch(`${EVOLUTION_API_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`, {
    method: "POST",
    headers: { "apikey": evolutionApiKey.value(), "Content-Type": "application/json" },
    body: JSON.stringify({
      number: numero,
      mediatype: ehImagem ? "image" : "document",
      mimetype, media: buffer.toString("base64"), fileName: nome, caption: caption || ""
    })
  });
  if (!resp.ok) throw new Error(`Evolution ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
}

exports.claudeWorker = onRequest(
  { secrets: [claudeWorkerKey, evolutionApiKey], memory: "512MiB", timeoutSeconds: 300, invoker: "public" },
  async (req, res) => {
    const k = req.get("x-worker-key") || "";
    const esperado = claudeWorkerKey.value();
    if (!k || k.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(esperado))) {
      res.status(403).json({ erro: "proibido" }); return;
    }
    const db = admin.firestore();
    const col = db.collection("claudeChat");
    const body = req.body || {};
    try {
      // Pega a mensagem pendente mais antiga e marca como "processando".
      if (body.acao === "pegar") {
        const snap = await col.where("status", "==", "pendente").get();
        const docs = snap.docs.sort((a, b) =>
          ((a.data().criadoEm || {}).toMillis?.() || 0) - ((b.data().criadoEm || {}).toMillis?.() || 0));
        for (const d of docs) {
          const ok = await db.runTransaction(async t => {
            const atual = await t.get(d.ref);
            if (atual.data().status !== "pendente") return false;
            t.update(d.ref, { status: "processando" });
            return true;
          });
          if (!ok) continue;
          const x = d.data();
          const acessos = await db.collection("claudeChatAcessos").where("usuario", "==", x.usuario).limit(1).get();
          const nome = acessos.empty ? x.usuario : acessos.docs[0].data().nome;
          res.json({ msg: { id: d.id, usuario: x.usuario, nome, texto: x.texto, tipo: x.tipo || null } });
          return;
        }
        res.json({ msg: null });
        return;
      }

      // Resposta do agente (+ arquivos em base64, que vão pro Storage e WhatsApp).
      if (body.acao === "responder") {
        const ref = col.doc(String(body.msgId || ""));
        const orig = await ref.get();
        if (!orig.exists) { res.status(404).json({ erro: "mensagem não encontrada" }); return; }
        const usuario = orig.data().usuario;
        const acessos = await db.collection("claudeChatAcessos").where("usuario", "==", usuario).limit(1).get();
        const whatsapp = acessos.empty ? null : acessos.docs[0].data().whatsapp;

        const arquivos = [];
        const falhasZap = [];
        const bucket = admin.storage().bucket();
        for (const a of (body.arquivos || []).slice(0, 10)) {
          const nome = String(a.nome || "arquivo").replace(/[^\w.\- ()À-ú]/g, "_").slice(0, 120);
          const mimetype = String(a.mimetype || "application/octet-stream");
          const buffer = Buffer.from(String(a.base64 || ""), "base64");
          const caminho = `claudeChat/${usuario}/${Date.now()}_${nome}`;
          const token = crypto.randomUUID();
          await bucket.file(caminho).save(buffer, { contentType: mimetype, metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
          const url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(caminho)}?alt=media&token=${token}`;
          let zap = false;
          if (whatsapp) {
            try { await enviarArquivoEvolution(whatsapp, buffer, nome, mimetype, `🤖 Claude GW — ${nome}`); zap = true; }
            catch (e) { falhasZap.push(nome); logger.error("[claudeWorker] falha WhatsApp", { nome, erro: e.message }); }
          }
          arquivos.push({ nome, url, whatsapp: zap });
        }
        let texto = String(body.texto || "").slice(0, 100000);
        if (falhasZap.length) texto += `\n\n⚠️ Não consegui mandar pelo WhatsApp: ${falhasZap.join(", ")} (o link está aqui no chat).`;

        await col.add({
          usuario, papel: "assistant", texto, tipo: null,
          status: body.erro ? "erro" : "ok", arquivos,
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        });
        await ref.update({ status: body.erro ? "erro" : "ok" });
        res.json({ ok: true, arquivos: arquivos.length });
        return;
      }

      res.status(400).json({ erro: "ação desconhecida" });
    } catch (e) {
      logger.error("[claudeWorker] erro", { erro: e.message });
      res.status(500).json({ erro: e.message });
    }
  }
);
