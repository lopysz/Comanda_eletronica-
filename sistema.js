const crypto = require('crypto');
const URL_DB = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KEY_DB = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
// Senhas de teste. Troque criando SENHA_GARCOM e SENHA_CAIXA na Vercel.
const USERS = { garcom: process.env.SENHA_GARCOM || '1234', caixa: process.env.SENHA_CAIXA || '1234' };
const padrao = n => Object.hasOwn(USERS, n);
async function usuario(nome) {
  const u = JSON.parse((await db('HGET', 'usuarios', nome)) || 'null');
  if (!u && !padrao(nome)) return null;
  return { ...u, nome, perfil: padrao(nome) ? nome : u.perfil };
}
const hash = (senha, sal) => crypto.scryptSync(String(senha), sal, 32).toString('hex');
const sign = u => u.nome + '.' + crypto.createHmac('sha256', KEY_DB + (u.hash || USERS[u.nome])).update(u.nome).digest('hex');
async function usuarios() {
  const h = await db('HKEYS', 'usuarios');
  return Promise.all([...new Set([...Object.keys(USERS), ...h])].map(async n => { const u = await usuario(n); return { nome: n, perfil: u.perfil, remover: !!u.remover, fixo: padrao(n) }; }));
}

const CARDAPIO = `Bebidas|Refrigerante KS:7,Água tônica:7,H2O 500ml:9,Água com gás 500ml:5,Água mineral 500ml:4.5,Energético:15
Sucos|Suco de polpa copo:14,Suco de polpa jarra P:26,Suco de polpa jarra G:38,Suco de laranja copo:16,Suco de laranja jarra P:28,Suco de laranja jarra G:40,Adicional com leite:2,Adicional 2ª fruta:3
Cervejas|Brahma Puro Malte 600ml:18,Estrella Galicia 600ml:17,Skol 600ml:16,Original 600ml:18,Heineken 600ml:20,Petra 600ml:18,Eisenbahn 600ml:18,Heineken zero lata:11
Drinks|Caipirinha de cerveja:30,Caipirinha de saquê:28,Caipirinha de vodka:28,Caipirinha de cachaça:26,Batida de fruta:26,Rabo de galo:18,Mojito:28,Sex on the beach:28,Espanhola:24,Gin tônica:26,Moscow mule:28,Gin tropical:28,Piña colada:26,Cozumel:26
Doses|Dose Salinas / Smirnoff:16,Dose de cachaça:14,Vinho (taça):25,Batida de fruta (dose):28,Whisky:30
Kids|Limonada italiana:22,Limonada suíça:22,Paradise:24,Frozen:20`
  .split('\n').flatMap(l => { const [cat, s] = l.split('|'); return s.split(',').map(x => { const [nome, p] = x.split(':'); return { cat, nome, preco: +p }; }); })
  .map((p, i) => ({ id: 'p' + i, ...p }));

async function db(...cmd) {
  const r = await fetch(URL_DB, { method: 'POST', headers: { Authorization: 'Bearer ' + KEY_DB }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
const produtos = async () => CARDAPIO.concat((await db('LRANGE', 'produtos', 0, -1)).map(JSON.parse));
const erro = m => { throw Object.assign(new Error(m), { user: true }); };

module.exports = async (req, res) => {
  try {
    if (!URL_DB) erro('Banco não configurado: adicione o Upstash Redis no projeto da Vercel e faça um novo deploy.');
    const b = req.body || {};
    if (b.acao === 'login') {
      const u = await usuario(String(b.usuario || ''));
      if (!u || (u.hash ? hash(b.senha, u.sal) !== u.hash : USERS[u.nome] !== b.senha)) erro('Usuário ou senha incorretos.');
      return res.json({ token: sign(u), perfil: u.perfil });
    }
    const eu = await usuario(String(b.token || '').split('.')[0]);
    if (!eu || sign(eu) !== b.token) return res.status(401).json({ erro: 'Entre novamente.' });
    const perfil = eu.perfil;
    const soCaixa = () => perfil === 'caixa' || erro('Só o caixa pode fazer isso.');

    if (['salvarUsuario', 'permissao', 'apagarUsuario'].includes(b.acao)) {
      soCaixa();
      const nome = String(b.nome || '').trim().toLowerCase();
      if (!/^[\p{L}\p{N}_-]{2,20}$/u.test(nome)) erro('Use um nome de 2 a 20 letras ou números, sem espaços.');
      const u = await usuario(nome);
      if (b.acao === 'apagarUsuario') {
        if (padrao(nome) || nome === eu.nome) erro('Esse perfil não pode ser apagado.');
        await db('HDEL', 'usuarios', nome);
      } else if (b.acao === 'permissao') {
        if (!u || u.perfil !== 'garcom') erro('Garçom não encontrado.');
        await db('HSET', 'usuarios', nome, JSON.stringify({ ...u, remover: !!b.remover }));
      } else {
        const senha = String(b.senha || ''), sal = crypto.randomBytes(16).toString('hex');
        if (senha.length < 4) erro('A senha precisa de pelo menos 4 caracteres.');
        if (u && !b.trocar) erro('Já existe um perfil com esse nome.');
        const tipo = u ? u.perfil : b.perfil === 'caixa' ? 'caixa' : 'garcom';
        await db('HSET', 'usuarios', nome, JSON.stringify({ ...u, perfil: tipo, sal, hash: hash(senha, sal) }));
        if (nome === eu.nome) return res.json({ token: sign(await usuario(nome)) });
      }
    } else if (b.acao === 'novoProduto') {
      soCaixa();
      const nome = String(b.nome || '').trim().slice(0, 60), preco = Math.round(b.preco * 100) / 100;
      if (!nome || !(preco > 0)) erro('Informe nome e preço.');
      await db('RPUSH', 'produtos', JSON.stringify({ id: crypto.randomUUID(), cat: String(b.cat || 'Outros').trim().slice(0, 30) || 'Outros', nome, preco }));
    } else if (b.acao !== 'estado') {
      const n = Number(b.n);
      if (!Number.isInteger(n) || n < 1 || n > 300) erro('Comanda inválida.');
      // trava para garçom e caixa não sobrescreverem um ao outro
      const trava = 'trava:' + n;
      if (!(await db('SET', trava, 1, 'NX', 'PX', b.acao === 'nfce' ? 60000 : 5000))) erro('Comanda em uso, tente de novo.');
      try {
        let c = JSON.parse((await db('HGET', 'comandas', n)) || 'null');
        if (b.acao === 'abrir') {
          soCaixa();
          if (c) erro('Essa comanda já está aberta.');
          const cliente = String(b.cliente || '').trim().slice(0, 60);
          if (!cliente) erro('Informe o nome do cliente.');
          c = { cliente, itens: [] };
        } else {
          if (!c) erro('Essa comanda está fechada.');
          if (c.nfce && b.acao !== 'fechar') erro('A NFC-e desta comanda já foi emitida.');
          if (b.acao === 'adicionar') {
            const lista = await produtos();
            for (const it of b.itens || []) {
              const p = lista.find(x => x.id === it.id), qtd = Math.floor(it.qtd);
              if (p && qtd > 0 && qtd < 100) c.itens.push({ uid: crypto.randomUUID(), nome: p.nome, preco: p.preco, qtd, obs: String(it.obs || '').slice(0, 80), por: eu.nome, hora: Date.now() });
            }
          } else if (b.acao === 'nfce') {
            soCaixa();
            if (!process.env.NFCE_URL) erro('Falta configurar NFCE_URL e NFCE_CHAVE na Vercel.');
            if (!c.itens.length) erro('Comanda sem itens.');
            if (!['01', '03', '04', '17'].includes(b.pagamento)) erro('Forma de pagamento inválida.');
            if (!c.numero) { c.numero = await db('INCR', 'nfce_numero'); await db('HSET', 'comandas', n, JSON.stringify(c)); }
            const r = await fetch(process.env.NFCE_URL, { method: 'POST', headers: { 'X-Chave': process.env.NFCE_CHAVE }, body: JSON.stringify({ numero: c.numero, pagamento: b.pagamento, itens: c.itens }) });
            const j = await r.json();
            if (!r.ok) erro(j.erro || 'A nota não foi autorizada.');
            await db('HSET', 'nfce', j.chave, j.xml);
            c.nfce = j.chave;
          } else if (b.acao === 'remover') {
            perfil === 'caixa' || eu.remover || erro('Você não tem permissão para tirar pedidos.'); c.itens = c.itens.filter(i => i.uid !== b.uid);
          } else if (b.acao === 'fechar') {
            soCaixa();
            await db('RPUSH', 'historico', JSON.stringify({ n, ...c, fechada: Date.now() }));
            c = null;
          } else erro('Ação inválida.');
        }
        if (c) await db('HSET', 'comandas', n, JSON.stringify(c));
        else await db('HDEL', 'comandas', n);
      } finally { await db('DEL', trava); }
    }
    const h = await db('HGETALL', 'comandas'), comandas = {};
    for (let i = 0; i < h.length; i += 2) comandas[h[i]] = JSON.parse(h[i + 1]);
    res.json({ comandas, produtos: await produtos(), eu: { nome: eu.nome, perfil, remover: perfil === 'caixa' || !!eu.remover }, usuarios: perfil === 'caixa' ? await usuarios() : [] });
  } catch (e) {
    res.status(e.user ? 400 : 500).json({ erro: e.user ? e.message : 'Falha no servidor. Tente de novo.' });
  }
};
