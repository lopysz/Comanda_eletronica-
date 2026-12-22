const crypto = require('crypto');
const URL_DB = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KEY_DB = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
// Senhas de teste. Troque criando SENHA_GARCOM e SENHA_CAIXA na Vercel.
const USERS = { garcom: process.env.SENHA_GARCOM || '1234', caixa: process.env.SENHA_CAIXA || '1234' };
const sign = u => u + '.' + crypto.createHmac('sha256', KEY_DB + USERS[u]).update(u).digest('hex');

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
      if (!Object.hasOwn(USERS, b.usuario) || USERS[b.usuario] !== b.senha) erro('Usuário ou senha incorretos.');
      return res.json({ token: sign(b.usuario), perfil: b.usuario });
    }
    const perfil = String(b.token || '').split('.')[0];
    if (!Object.hasOwn(USERS, perfil) || sign(perfil) !== b.token) return res.status(401).json({ erro: 'Entre novamente.' });
    const soCaixa = () => perfil === 'caixa' || erro('Só o caixa pode fazer isso.');

    if (b.acao === 'novoProduto') {
      soCaixa();
      const nome = String(b.nome || '').trim().slice(0, 60), preco = Math.round(b.preco * 100) / 100;
      if (!nome || !(preco > 0)) erro('Informe nome e preço.');
      await db('RPUSH', 'produtos', JSON.stringify({ id: crypto.randomUUID(), cat: String(b.cat || 'Outros').trim().slice(0, 30) || 'Outros', nome, preco }));
    } else if (b.acao !== 'estado') {
      const n = Number(b.n);
      if (!Number.isInteger(n) || n < 1 || n > 300) erro('Comanda inválida.');
      // trava para garçom e caixa não sobrescreverem um ao outro
      const trava = 'trava:' + n;
      if (!(await db('SET', trava, 1, 'NX', 'PX', 5000))) erro('Comanda em uso, tente de novo.');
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
          if (b.acao === 'adicionar') {
            const lista = await produtos();
            for (const it of b.itens || []) {
              const p = lista.find(x => x.id === it.id), qtd = Math.floor(it.qtd);
              if (p && qtd > 0 && qtd < 100) c.itens.push({ uid: crypto.randomUUID(), nome: p.nome, preco: p.preco, qtd, obs: String(it.obs || '').slice(0, 80), por: perfil, hora: Date.now() });
            }
          } else if (b.acao === 'remover') {
            soCaixa(); c.itens = c.itens.filter(i => i.uid !== b.uid);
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
    res.json({ comandas, produtos: await produtos() });
  } catch (e) {
    res.status(e.user ? 400 : 500).json({ erro: e.user ? e.message : 'Falha no servidor. Tente de novo.' });
  }
};
