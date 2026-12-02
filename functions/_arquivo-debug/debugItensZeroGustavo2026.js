// Função de debug removida da nuvem em 02/12/2026 (estava publicada mas fora do código-fonte).
// Recuperada do pacote publicado (gs://gcf-v2-sources-472820177992-us-central1/debugItensZeroGustavo2026/function-source.zip).
// Depende de helpers do functions/index.js daquela época (db, onCall etc.).

exports.debugItensZeroGustavo2026 = onCall(async () => {
  const folhaSnap = await db.collection("folhas").orderBy("criadoEm", "desc").limit(1).get();
  if (folhaSnap.empty) return { erro: "nenhuma folha" };
  const folha = folhaSnap.docs[0].data();
  const grupo = (folha.grupos || []).find(g => (g.funcionario || {}).nome === "Gustavo Paulo Gomes");
  return {
    folhaStatus: folha.status,
    itensGustavo: grupo ? grupo.itens : null
  };
});
