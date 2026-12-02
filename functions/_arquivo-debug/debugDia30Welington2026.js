// Função de debug removida da nuvem em 02/12/2026 (estava publicada mas fora do código-fonte).
// Recuperada do pacote publicado (gs://gcf-v2-sources-472820177992-us-central1/debugDia30Welington2026/function-source.zip).
// Depende de helpers do functions/index.js daquela época (db, onCall etc.).

exports.debugDia30Welington2026 = onCall(async () => {
  const inicio = new Date(2026, 8, 29);
  const fim = new Date(2026, 9, 1);
  const ids = { QPUuc7qcVuQLPOwfzQab: "Welington", yWA4GWGM0dWUwbGx7GP1: "Gustavo" };
  const out = {};
  for (const [id, nome] of Object.entries(ids)) {
    const snap = await db.collection("pontos")
      .where("funcionarioId", "==", id)
      .where("timestamp", ">=", admin.firestore.Timestamp.fromDate(inicio))
      .where("timestamp", "<", admin.firestore.Timestamp.fromDate(fim))
      .get();
    const pontos = snap.docs.map(d => {
      const p = d.data();
      return { id: d.id, tipo: p.tipo, timestamp: p.timestamp ? p.timestamp.toDate().toISOString() : null };
    }).sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
    const diariaSnap = await db.collection("diarias").doc(id).get();
    out[nome] = { pontos, diasAtuais: diariaSnap.exists ? (diariaSnap.data().dias || []).map(d => d.localId) : null };
  }
  return out;
});
