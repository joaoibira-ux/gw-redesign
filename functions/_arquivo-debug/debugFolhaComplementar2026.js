// Função de debug removida da nuvem em 02/12/2026 (estava publicada mas fora do código-fonte).
// Recuperada do pacote publicado (gs://gcf-v2-sources-472820177992-us-central1/debugFolhaComplementar2026/function-source.zip).
// Depende de helpers do functions/index.js daquela época (db, onCall etc.).

exports.debugFolhaComplementar2026 = onCall(async () => {
  const folhaSnap = await db.collection("folhas").orderBy("criadoEm", "desc").limit(1).get();
  if (folhaSnap.empty) return null;
  const folha = folhaSnap.docs[0].data();
  const alvos = ["Welington Francisco Ferreira da Mota", "Marcone Brito da Silva", "Geryson José da Silva"];
  const grupos = (folha.grupos || []).filter(g => alvos.includes((g.funcionario || {}).nome));
  return { status: folha.status, grupos };
});
