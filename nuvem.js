// Sincronização com a nuvem (Supabase) da versão web do Leitor de Questões.
// Conversa direto com as APIs HTTP do Supabase (login, banco e arquivos), sem biblioteca extra.
//
// Como funciona:
//  - tudo continua salvo no aparelho (IndexedDB), e o app funciona offline;
//  - cada mudança feita aqui fica numa fila ("pendentes") e é enviada alguns segundos depois;
//  - de tempos em tempos (ao abrir, ao voltar para o app, e a cada 45 s com o app aberto)
//    o app baixa só o que mudou no banco desde a última vez e junta com o que tem;
//  - em cada questão vale a marcação mais recente (o banco também garante isso).
(() => {
  const URL_PADRAO = 'https://mjtvvxikzcntrkujoaxb.supabase.co';
  const CHAVE_PADRAO = 'sb_publishable_z8PeSGDZwHy_cIc5_mkCRg_M9C6dGH-'; // chave pública (pode ficar no código)
  const BASE = (globalThis.LEITOR_NUVEM_URL || URL_PADRAO).replace(/\/$/, '');
  const CHAVE = globalThis.LEITOR_NUVEM_CHAVE || CHAVE_PADRAO;
  const ST = globalThis.LeitorStore, SY = globalThis.LeitorSync;
  if (!ST || !SY || !window.api) return;

  const ls = {
    get(k, fb) { try { const v = localStorage.getItem(k); return v == null ? fb : JSON.parse(v); } catch { return fb; } },
    set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  const LIMITE_PDF = 50 * 1024 * 1024;
  const TABELAS = ['materias', 'pdfs', 'marcacoes'];

  // ---------- estado visível para o app ----------
  const est = { logado: false, email: '', ocupado: false, ultimo: 0, erro: '', pendentes: 0, enviandoPdfs: 0, baixandoPdfs: 0 };
  const ouvintesEstado = [], ouvintesRemoto = [];
  const avisar = () => { for (const f of ouvintesEstado) { try { f({ ...est }); } catch {} } };

  // fila de mudanças deste aparelho (declarada antes do login, que pode zerar tudo)
  let pend = ls.get('nuvem:pend', { m: {}, p: {}, pd: {}, t: {} });  // m: {fp:{chave:1}}, p: pdfs, pd: pdfs apagados, t: matérias
  let marcarTudo = ls.get('nuvem:tudo', false);

  // ---------- sessão (login) ----------
  let sessao = ls.get('nuvem:sessao', null);
  const jwt = (t) => { try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return {}; } };
  function guardarSessao(s) {
    if (!s || !s.access_token) { sessao = null; ls.set('nuvem:sessao', null); est.logado = false; est.email = ''; avisar(); return; }
    const p = jwt(s.access_token);
    const contaAntes = ls.get('nuvem:conta', null);
    sessao = { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at || (p.exp || 0), uid: p.sub, email: p.email || s.user?.email || '' };
    ls.set('nuvem:sessao', sessao);
    if (contaAntes !== sessao.uid) {               // outra conta (ou a primeira vez): recomeça do zero e manda tudo
      ls.set('nuvem:conta', sessao.uid);
      for (const t of TABELAS) ls.set('nuvem:cursor:' + t, null);
      ls.set('nuvem:arqRemoto', {}); ls.set('nuvem:enviados', {});
      marcarTudo = true; ls.set('nuvem:tudo', true);
    }
    est.logado = true; est.email = sessao.email; avisar();
  }
  if (sessao) { est.logado = true; est.email = sessao.email; }

  async function req(caminho, { method = 'GET', body, headers = {}, auth = true, raw = false } = {}) {
    const h = { apikey: CHAVE, ...headers };
    if (auth) {
      await tokenValido();
      if (!sessao) throw new Error('Você saiu da conta');
      h.Authorization = 'Bearer ' + sessao.access_token;
    }
    if (body !== undefined && !(body instanceof Blob) && !h['Content-Type']) h['Content-Type'] = 'application/json';
    const r = await fetch(BASE + caminho, { method, headers: h, body: body === undefined ? undefined : (body instanceof Blob ? body : JSON.stringify(body)) });
    if (r.status === 401 && auth && !req._retry) {        // token expirou no meio do caminho: renova uma vez
      req._retry = true; try { await renovar(true); return await req(caminho, { method, body, headers, auth, raw }); } finally { req._retry = false; }
    }
    if (!r.ok) {
      let msg = r.status + ''; try { const j = await r.json(); msg = j.msg || j.message || j.error_description || j.error || msg; } catch {}
      const e = new Error(msg); e.status = r.status; throw e;
    }
    if (raw) return r;
    const tx = await r.text(); return tx ? JSON.parse(tx) : null;
  }
  let renovando = null;
  async function renovar(forcar) {
    if (!sessao?.refresh_token) return;
    if (renovando) return renovando;
    renovando = (async () => {
      try {
        const s = await req('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: sessao.refresh_token }, auth: false });
        guardarSessao(s);
      } catch (e) {
        if (e.status === 400 || e.status === 401) { guardarSessao(null); est.erro = 'A sessão expirou. Entre de novo.'; avisar(); }
        else throw e;
      } finally { renovando = null; }
    })();
    return renovando;
  }
  async function tokenValido() { if (sessao && Date.now() / 1000 > (sessao.expires_at || 0) - 60) await renovar(); }

  // volta do link do e-mail: o Supabase devolve a sessão no endereço (#access_token=...)
  function lerLinkDoEmail() {
    const h = location.hash || '';
    if (!/access_token=|error_description=/.test(h)) return false;
    const q = new URLSearchParams(h.slice(1));
    try { history.replaceState(null, '', location.pathname + location.search); } catch {}
    if (q.get('error_description')) { est.erro = 'O link de login não funcionou: ' + q.get('error_description').replace(/\+/g, ' '); return true; }
    guardarSessao({ access_token: q.get('access_token'), refresh_token: q.get('refresh_token'), expires_at: +q.get('expires_at') || 0 });
    est.boasVindas = true;
    return true;
  }
  lerLinkDoEmail();
  // o link também pode abrir na aba onde o app já estava aberto (só muda o fim do endereço)
  addEventListener('hashchange', () => { if (lerLinkDoEmail()) { avisar(); setTimeout(sincronizar, 300); } });

  // ---------- fila de mudanças deste aparelho ----------
  const salvarPend = () => { ls.set('nuvem:pend', pend); est.pendentes = contarPend(); avisar(); };
  const contarPend = () => Object.values(pend.m).reduce((a, o) => a + Object.keys(o).length, 0) + Object.keys(pend.p).length + Object.keys(pend.pd).length + Object.keys(pend.t).length;
  est.pendentes = contarPend();
  let aplicandoRemoto = false;
  ST.ouvir((tipo, d) => {
    if (aplicandoRemoto) return;
    if (tipo === 'marca') { const o = pend.m[d.fp] || (pend.m[d.fp] = {}); for (const k of d.chaves) o[k] = 1; }
    else if (tipo === 'pdf') for (const fp of d) { pend.p[fp] = 1; delete pend.pd[fp]; }
    else if (tipo === 'pdf-del') for (const fp of d) { pend.pd[fp] = Date.now(); delete pend.p[fp]; }
    else if (tipo === 'mat') for (const id of d) pend.t[id] = 1;
    else if (tipo === 'tudo') { marcarTudo = true; ls.set('nuvem:tudo', true); }
    salvarPend(); agendarEnvio();
  });
  async function filaTudo() {             // primeira sincronização: manda tudo o que existe neste aparelho
    for (const k of await ST.kvKeys('marks:')) {
      const d = await ST.kvGet(k, null); if (!d?.fp) continue;
      const o = pend.m[d.fp] || (pend.m[d.fp] = {});
      for (const c of [...Object.keys(d.marks || {}), ...Object.keys(d.apagadas || {})]) o[c] = 1;
    }
    for (const e of await ST.lib()) pend.p[e.fp] = 1;
    const md = await ST.matData();
    for (const m of md.materias) pend.t[m.id] = 1;
    for (const id of Object.keys(md.apagadas)) pend.t[id] = 1;
    marcarTudo = false; ls.set('nuvem:tudo', false); salvarPend();
  }

  // ---------- enviar ----------
  const lote = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
  async function upsert(tabela, conflito, linhas) {
    for (const parte of lote(linhas, 400))
      await req(`/rest/v1/${tabela}?on_conflict=${conflito}`, { method: 'POST', body: parte, headers: { Prefer: 'resolution=merge-duplicates,return=minimal' } });
  }
  const semLocal = ({ path: _p, exists: _x, ...e }) => e;
  async function enviar() {
    if (marcarTudo) await filaTudo();
    const p = pend; pend = { m: {}, p: {}, pd: {}, t: {} }; salvarPend();   // o que chegar durante o envio vai para a próxima rodada
    try {
      const uid = sessao.uid, now = Date.now();
      // marcações
      const linhasM = [];
      for (const [fp, chaves] of Object.entries(p.m)) {
        const d = await ST.loadMarks(fp);
        for (const c of Object.keys(chaves)) {
          const m = d.marks?.[c];
          if (m && m.s) linhasM.push({ user_id: uid, fp, chave: c, dados: m, apagada: false, t: SY.markTime(m) || now });
          else linhasM.push({ user_id: uid, fp, chave: c, dados: null, apagada: true, t: d.apagadas?.[c] || now });
        }
      }
      // lista de PDFs (sobe também o arquivo, se ainda não estiver lá)
      const l = await ST.lib(), porFp = new Map(l.map(e => [e.fp, e]));
      const arqRemoto = ls.get('nuvem:arqRemoto', {}), enviados = ls.get('nuvem:enviados', {});
      const linhasP = [];
      for (const fp of Object.keys(p.p)) {
        const e = porFp.get(fp); if (!e) continue;
        linhasP.push({ user_id: uid, fp, dados: semLocal(e), arquivo: !!(arqRemoto[fp] || enviados[fp]), apagada: false, t: now });
      }
      for (const [fp, t] of Object.entries(p.pd)) linhasP.push({ user_id: uid, fp, dados: {}, arquivo: !!arqRemoto[fp], apagada: true, t: +t || now });
      // matérias
      const md = await ST.matData(), porId = new Map(md.materias.map(m => [m.id, m]));
      const linhasT = [];
      for (const id of Object.keys(p.t)) {
        const m = porId.get(id);
        if (m) linhasT.push({ user_id: uid, id, dados: m, apagada: false, t: m.atualizada || now });
        else linhasT.push({ user_id: uid, id, dados: null, apagada: true, t: md.apagadas[id] || now });
      }
      if (linhasT.length) await upsert('materias', 'user_id,id', linhasT);
      if (linhasP.length) await upsert('pdfs', 'user_id,fp', linhasP);
      if (linhasM.length) await upsert('marcacoes', 'user_id,fp,chave', linhasM);
    } catch (e) {
      // devolve para a fila e tenta depois
      for (const [fp, o] of Object.entries(p.m)) Object.assign(pend.m[fp] || (pend.m[fp] = {}), o);
      Object.assign(pend.p, p.p); Object.assign(pend.pd, p.pd); Object.assign(pend.t, p.t); salvarPend();
      throw e;
    }
  }

  async function enviarArquivos() {
    const l = await ST.lib();
    const arqRemoto = ls.get('nuvem:arqRemoto', {}), enviados = ls.get('nuvem:enviados', {}), grandes = ls.get('nuvem:grandes', {});
    const falta = l.filter(e => e.path && !arqRemoto[e.fp] && !enviados[e.fp] && !grandes[e.fp]);
    for (const e of falta) {
      const rec = await ST.fileGet(e.path); if (!rec) continue;
      if (rec.blob.size > LIMITE_PDF) { grandes[e.fp] = 1; ls.set('nuvem:grandes', grandes); continue; }
      est.enviandoPdfs = falta.length - falta.indexOf(e); avisar();
      await req(`/storage/v1/object/pdfs/${sessao.uid}/${encodeURIComponent(e.fp)}.pdf`, { method: 'POST', body: rec.blob, headers: { 'Content-Type': 'application/pdf', 'x-upsert': 'true' } });
      enviados[e.fp] = 1; ls.set('nuvem:enviados', enviados);
      await upsert('pdfs', 'user_id,fp', [{ user_id: sessao.uid, fp: e.fp, dados: semLocal(e), arquivo: true, apagada: false, t: Date.now() }]);
    }
    est.enviandoPdfs = 0;
  }

  // ---------- baixar o que mudou ----------
  async function baixarTabela(t) {
    const cur = ls.get('nuvem:cursor:' + t, null);
    // volta 5 s no tempo para não perder nada gravado ao mesmo tempo (receber de novo não faz mal)
    const desde = cur ? new Date(new Date(cur).getTime() - 5000).toISOString() : null;
    const linhas = [];
    for (let off = 0; ; off += 1000) {
      const f = desde ? `&updated_at=gt.${encodeURIComponent(desde)}` : '';
      const parte = await req(`/rest/v1/${t}?select=*${f}&order=updated_at.asc&limit=1000&offset=${off}`);
      linhas.push(...parte);
      if (parte.length < 1000) break;
    }
    return { linhas, max: linhas.length ? linhas[linhas.length - 1].updated_at : cur };
  }
  async function receber() {
    const res = {};
    for (const t of TABELAS) res[t] = await baixarTabela(t);
    const muda = { fps: new Set(), marcas: {}, materias: null, lib: false };
    aplicandoRemoto = true;
    try {
      // matérias
      if (res.materias.linhas.length) {
        const vivas = [], apag = {};
        for (const r of res.materias.linhas) {
          if (r.apagada) apag[r.id] = Math.max(apag[r.id] || 0, +r.t);
          else if (r.dados) vivas.push({ ...r.dados, atualizada: Math.max(r.dados.atualizada || 0, +r.t) });
        }
        const local = await ST.matData();
        const mm = SY.mergeMaterias(local, { materias: vivas, apagadas: apag });
        await ST.kvSet('materias', { materias: mm.materias, apagadas: mm.apagadas, updated: Date.now() });
        muda.materias = mm.materias;
      }
      // lista de PDFs
      if (res.pdfs.linhas.length) {
        const arqRemoto = ls.get('nuvem:arqRemoto', {});
        const vivos = [], mortos = new Map();
        for (const r of res.pdfs.linhas) {
          if (r.arquivo) arqRemoto[r.fp] = 1;
          if (r.apagada) mortos.set(r.fp, Math.max(mortos.get(r.fp) || 0, +r.t || 0)); else vivos.push({ ...(r.dados || {}), fp: r.fp });
        }
        ls.set('nuvem:arqRemoto', arqRemoto);
        // removido aqui e ainda não enviado: não volta pela nuvem
        const vivosOk = vivos.filter(v => !pend.pd[v.fp]);
        let l = SY.mergeLibrary(await ST.lib(), vivosOk).pdfs;
        // exclusão vinda da nuvem só vale se for mais nova do que a última vez que o PDF entrou/foi aberto aqui
        // (antes, adicionar de novo um PDF que já tinha sido removido fazia ele sumir na sincronização seguinte)
        if (mortos.size) l = l.filter(e => !mortos.has(e.fp) || vivosOk.some(v => v.fp === e.fp) || mortos.get(e.fp) <= Math.max(e.adicionado || 0, e.lastOpened || 0));
        await ST.writeLib(l); muda.lib = true;
      }
      // marcações
      if (res.marcacoes.linhas.length) {
        const porFp = {};
        for (const r of res.marcacoes.linhas) {
          const b = porFp[r.fp] || (porFp[r.fp] = { marks: {}, apagadas: {}, updated: 0 });
          if (r.apagada) b.apagadas[r.chave] = +r.t;
          else if (r.dados) b.marks[r.chave] = { ...r.dados, t: r.dados.t || +r.t };
          b.updated = Math.max(b.updated, +r.t);
        }
        const l = await ST.lib(), porFpLib = new Map(l.map(e => [e.fp, e]));
        for (const [fp, b] of Object.entries(porFp)) {
          const a = await ST.loadMarks(fp);
          const m = SY.mergeMarks(a, b);
          if (!m.mudou && a.marks) continue;
          await ST.kvSet('marks:' + fp, { ...a, name: m.name || porFpLib.get(fp)?.name, cur: a.cur ?? m.cur, fp, marks: m.marks, apagadas: m.apagadas, updated: m.updated });
          const e = porFpLib.get(fp); if (e) { e.stats = SY.statsOf(m.marks, e.stats?.total || e.total); muda.lib = true; }
          muda.fps.add(fp); muda.marcas[fp] = m.marks;
        }
        if (muda.lib) await ST.writeLib(l);
      }
    } finally { aplicandoRemoto = false; }
    for (const t of TABELAS) if (res[t].max) ls.set('nuvem:cursor:' + t, res[t].max);
    if (muda.materias || muda.lib || muda.fps.size) {
      const info = { fps: [...muda.fps], marcas: muda.marcas, materias: muda.materias, lib: muda.lib };
      for (const f of ouvintesRemoto) { try { f(info); } catch (e) { console.warn(e); } }
    }
    return res;
  }

  async function baixarArquivos() {
    const l = await ST.lib(), arqRemoto = ls.get('nuvem:arqRemoto', {});
    const falta = [];
    for (const e of l) if (arqRemoto[e.fp] && !(e.path && await ST.fileHas(e.path))) falta.push(e);
    let algum = false;
    for (const [i, e] of falta.entries()) {
      est.baixandoPdfs = falta.length - i; avisar();
      try {
        const r = await req(`/storage/v1/object/authenticated/pdfs/${sessao.uid}/${encodeURIComponent(e.fp)}.pdf`, { raw: true });
        const data = new Uint8Array(await r.arrayBuffer());
        const key = 'pdf:' + await ST.hashOf(data);
        if (!await ST.fileHas(key)) await ST.fileSet(key, { blob: new Blob([data], { type: 'application/pdf' }), name: e.name });
        const atual = await ST.lib(); const x = atual.find(y => y.fp === e.fp);
        if (x) { x.path = key; aplicandoRemoto = true; try { await ST.writeLib(atual); } finally { aplicandoRemoto = false; } }
        algum = true;
      } catch (err) { if (err.status !== 404 && err.status !== 400) throw err; }
    }
    est.baixandoPdfs = 0;
    if (algum) for (const f of ouvintesRemoto) { try { f({ fps: [], marcas: {}, materias: null, lib: true, arquivos: true }); } catch {} }
  }

  // ---------- ciclo ----------
  let rodando = null, deNovo = false;
  async function sincronizar() {
    if (!sessao) return;
    if (!navigator.onLine) { est.erro = 'Sem internet: as mudanças ficam guardadas e vão quando a conexão voltar.'; avisar(); return; }
    if (rodando) { deNovo = true; return rodando; }
    rodando = (async () => {
      est.ocupado = true; est.erro = ''; avisar();
      try {
        await tokenValido();
        await receber();           // primeiro junta o que veio de fora…
        await enviar();            // …depois manda o que mudou aqui
        await enviarArquivos();
        await baixarArquivos();
        est.ultimo = Date.now(); ls.set('nuvem:ultimo', est.ultimo);
        if (!contarPend()) await ST.kvSet('ultimoBackup', est.ultimo);   // a nuvem conta como backup
      } catch (e) {
        est.erro = /Failed to fetch|NetworkError|Load failed/i.test(e.message) ? 'Sem conexão com a nuvem agora. Tento de novo em instantes.' : 'Erro ao sincronizar: ' + e.message;
        console.warn('nuvem', e);
      } finally {
        est.ocupado = false; est.enviandoPdfs = 0; est.baixandoPdfs = 0; avisar();
        rodando = null;
        if (deNovo) { deNovo = false; setTimeout(sincronizar, 500); }
      }
    })();
    return rodando;
  }
  est.ultimo = ls.get('nuvem:ultimo', 0);
  let tEnvio = null;
  function agendarEnvio() { if (!sessao) return; clearTimeout(tEnvio); tEnvio = setTimeout(sincronizar, 2500); }
  document.addEventListener('visibilitychange', () => {
    if (!sessao) return;
    if (document.hidden) { if (contarPend()) sincronizar(); } else sincronizar();
  });
  addEventListener('online', () => sincronizar());
  setInterval(() => { if (sessao && !document.hidden) sincronizar(); }, 45000);

  // ---------- o que o app usa ----------
  const redirect = location.origin + location.pathname;
  window.api.nuvem = {
    estado: () => ({ ...est }),
    onEstado: (f) => { ouvintesEstado.push(f); },
    onRemoto: (f) => { ouvintesRemoto.push(f); },
    sincronizar,
    async enviarLink(email) {
      await req(`/auth/v1/otp?redirect_to=${encodeURIComponent(redirect)}`, { method: 'POST', body: { email, create_user: true }, auth: false });
      ls.set('nuvem:emailPedido', email);
    },
    async entrarComSenha(email, senha) {
      const s = await req('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password: senha }, auth: false });
      ls.set('nuvem:emailPedido', email);
      guardarSessao(s); sincronizar();
    },
    async entrarComCodigo(email, codigo) {
      const s = await req('/auth/v1/verify', { method: 'POST', body: { type: 'email', email, token: String(codigo).trim() }, auth: false });
      guardarSessao(s); await sincronizar();
    },
    emailPedido: () => ls.get('nuvem:emailPedido', ''),
    async sair() {
      try { if (sessao) await req('/auth/v1/logout', { method: 'POST', body: {} }); } catch {}
      guardarSessao(null);
    },
  };
  if (sessao) setTimeout(sincronizar, 1500);
})();
