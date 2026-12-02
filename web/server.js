// servidor simples pra testar o IBGE_DESEMPREGO pela web
// na faculdade: npm install oracledb, ajuste a conexao e rode node server.js
// (nao precisa do Oracle Client instalado, o driver roda em modo thin)

const http = require('http');
const fs = require('fs');
const path = require('path');
const oracledb = require('oracledb');

// >>> AJUSTE AQUI PRA FACULDADE <<<
const DB_CONNECT = 'localhost:1539/FREEPDB1'; // host:porta/servico do oracle de la

// >>> COLE SUA CHAVE DO GEMINI AQUI (ou defina a variavel de ambiente GEMINI_API_KEY) <<<
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODELS = process.env.GEMINI_MODEL
    ? [process.env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-flash-lite-latest']
    : ['gemini-3.8-flash', 'gemini-flash-latest', 'gemini-flash-lite-latest'];

// Modo demonstracao local sem Oracle (use: node server.js --demo ou DEMO_CSV=1)
const MODO_DEMO = process.argv.includes('--demo') || process.env.DEMO_CSV === '1';

// senhas dos perfis, iguais as do Privilegios_IBGE.sql
const PERFIS = {
    dono:       { user: 'IBGE_DESEMPREGO', password: 'senha123' },
    mapa_app:   { user: 'mapa_app',        password: 'mapa123' },
    site_admin: { user: 'site_admin',      password: 'admin123' }
};

// objetos que a tela pode listar, sempre pelo schema do dono
const OBJETOS = [
    'PAIS', 'REGIOES', 'ANALISTAS', 'ESTADOS', 'MUNICIPIOS', 'AUDITORIA',
    'INDICADORES_SOCIAIS', 'HISTORICO_DESEMPREGO',
    'VW_DESEMPREGO_MUNICIPIO', 'VW_DESEMPREGO_ESTADO', 'VW_RANKING_DESEMPREGO'
];
const DONO = 'IBGE_DESEMPREGO';

function json(res, obj) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
}

function lerCorpo(req) {
    return new Promise((ok, falhou) => {
        let t = '';
        req.on('data', c => t += c);
        req.on('end', () => { try { ok(JSON.parse(t || '{}')); } catch (e) { falhou(e); } });
    });
}

// abre a conexao LOGANDO COM O PERFIL ESCOLHIDO,
// assim quem aplica as permissoes e o proprio oracle
async function abrir(perfil) {
    if (MODO_DEMO) return abrirDemo(perfil);
    return oracledb.getConnection({
        user: PERFIS[perfil].user,
        password: PERFIS[perfil].password,
        connectString: DB_CONNECT
    });
}

let baseDemoCache = null;
function carregarBaseDemo() {
    if (baseDemoCache) return baseDemoCache;
    const raiz = path.resolve(__dirname, '..');
    const lerCSV = (arquivo) => {
        const linhas = fs.readFileSync(path.join(raiz, arquivo), 'utf8').trim().split(/\r?\n/);
        const sep = l => l.split(';').map(v => v.replace(/^"|"$/g, ''));
        const cols = sep(linhas[0]);
        return linhas.slice(1).map(l => {
            const vals = sep(l);
            const obj = {};
            cols.forEach((c, i) => { obj[c] = vals[i]; });
            return obj;
        });
    };

    const estados = lerCSV('estados_ibge.csv').map(e => ({
        id_estado: Number(e.id_estado),
        nome: e.nome,
        sigla: e.sigla,
        regiao: e.regiao,
        populacao: Number(e.populacao),
        renda_media: Number(e.renda_media),
        taxa_desemprego: Number(e.taxa_desemprego)
    }));

    const municipios = lerCSV('municipios_ibge.csv').map(m => ({
        id_municipio: Number(m.id_municipio),
        id_estado: Number(m.id_estado),
        uf: m.uf,
        nome: m.nome,
        codigo_ibge: Number(m.codigo_ibge),
        populacao: Number(m.populacao),
        renda_media: Number(m.renda_media),
        taxa_desemprego: Number(m.taxa_desemprego)
    }));

    const indicadores = lerCSV('indicadores_sociais_ibge.csv').map(i => ({
        id_estado: Number(i.id_estado),
        idhm: Number(i.idhm),
        pct_pobreza: Number(i.pct_pobreza),
        indice_gini: Number(i.indice_gini)
    }));

    const porId = Object.fromEntries(estados.map(e => [e.id_estado, e]));
    const vwMunicipio = municipios.map(m => ({
        CODIGO_IBGE: m.codigo_ibge,
        NOME: m.nome,
        UF: m.uf,
        REGIAO: porId[m.id_estado]?.regiao || '',
        POPULACAO: m.populacao,
        RENDA_MEDIA: m.renda_media,
        TAXA_DESEMPREGO: m.taxa_desemprego
    }));

    const vwEstado = estados.map(e => {
        const ms = municipios.filter(m => m.id_estado === e.id_estado);
        const taxaMedia = ms.length ? Number((ms.reduce((s, m) => s + m.taxa_desemprego, 0) / ms.length).toFixed(2)) : e.taxa_desemprego;
        const rendaMedia = ms.length ? Number((ms.reduce((s, m) => s + m.renda_media, 0) / ms.length).toFixed(2)) : e.renda_media;
        return {
            SIGLA: e.sigla,
            NOME: e.nome,
            REGIAO: e.regiao,
            POPULACAO: e.populacao,
            TAXA_MEDIA: taxaMedia,
            RENDA_MEDIA: rendaMedia,
            QTD_MUNICIPIOS: ms.length
        };
    });

    baseDemoCache = { vwEstado, vwMunicipio, indicadores };
    return baseDemoCache;
}

function abrirDemo(perfil) {
    const base = carregarBaseDemo();
    const filtrarOrdenar = (rows, sql, binds) => {
        let out = [...rows];
        if (binds.regiao) out = out.filter(r => r.REGIAO.toUpperCase() === String(binds.regiao).toUpperCase());
        if (binds.uf) out = out.filter(r => r.UF === String(binds.uf).toUpperCase());
        if (binds.nome_busca) {
            const q = String(binds.nome_busca).replace(/%/g, '').toUpperCase();
            out = out.filter(r => r.NOME.toUpperCase().includes(q));
        }
        const taxaKey = out[0] && 'TAXA_MEDIA' in out[0] ? 'TAXA_MEDIA' : 'TAXA_DESEMPREGO';
        if (binds.taxa_min != null) out = out.filter(r => r[taxaKey] >= Number(binds.taxa_min));
        if (binds.taxa_max != null) out = out.filter(r => r[taxaKey] <= Number(binds.taxa_max));
        if (binds.renda_min != null) out = out.filter(r => r.RENDA_MEDIA >= Number(binds.renda_min));
        if (binds.renda_max != null) out = out.filter(r => r.RENDA_MEDIA <= Number(binds.renda_max));

        const mOrd = sql.match(/ORDER BY\s+(\w+)\s+(ASC|DESC)/i);
        if (mOrd) {
            const col = mOrd[1].toUpperCase();
            const dir = mOrd[2].toUpperCase() === 'ASC' ? 1 : -1;
            out.sort((a, b) => (a[col] - b[col]) * dir);
        }
        const mLim = sql.match(/FETCH FIRST\s+(\d+)\s+ROWS ONLY/i);
        if (mLim) out = out.slice(0, Number(mLim[1]));
        return out;
    };

    return {
        async execute(sql, binds = {}, opts = {}) {
            const s = sql.trim();
            if (s === 'SELECT USER FROM DUAL') return { rows: [[PERFIS[perfil].user.toUpperCase()]] };

            if (s.includes('fn_classificar_idhm')) {
                const ind = base.indicadores.find(i => i.id_estado === Number(binds.id));
                let cls = 'Sem dados';
                if (ind) {
                    if (ind.idhm < 0.5) cls = 'Muito baixo';
                    else if (ind.idhm < 0.6) cls = 'Baixo';
                    else if (ind.idhm < 0.7) cls = 'Médio';
                    else if (ind.idhm < 0.8) cls = 'Alto';
                    else cls = 'Muito alto';
                }
                const est = base.vwEstado.find(e => e.SIGLA === Object.keys(ID_ESTADO_POR_UF).find(k => ID_ESTADO_POR_UF[k] === Number(binds.id)));
                return { rows: [{ CLASSIFICACAO_IDHM: cls, MEDIA_DESEMPREGO: est ? est.TAXA_MEDIA : null }] };
            }

            if (s.includes('GROUP BY regiao')) {
                const regioes = [...new Set(base.vwEstado.map(e => e.REGIAO))].map(reg => {
                    const es = base.vwEstado.filter(e => e.REGIAO === reg);
                    return {
                        REGIAO: reg,
                        QTD_ESTADOS: es.length,
                        POPULACAO_TOTAL: es.reduce((a, b) => a + b.POPULACAO, 0),
                        TAXA_MEDIA: Number((es.reduce((a, b) => a + b.TAXA_MEDIA, 0) / es.length).toFixed(2)),
                        RENDA_MEDIA: Number((es.reduce((a, b) => a + b.RENDA_MEDIA, 0) / es.length).toFixed(2)),
                        TOTAL_MUNICIPIOS: es.reduce((a, b) => a + b.QTD_MUNICIPIOS, 0)
                    };
                }).sort((a, b) => b.TAXA_MEDIA - a.TAXA_MEDIA);
                return { rows: regioes };
            }

            if (s.includes('SUM(qtd_municipios) AS total_municipios FROM')) {
                return {
                    rows: [{
                        QTD_ESTADOS: base.vwEstado.length,
                        POPULACAO_TOTAL: base.vwEstado.reduce((a, b) => a + b.POPULACAO, 0),
                        TAXA_MEDIA: Number((base.vwEstado.reduce((a, b) => a + b.TAXA_MEDIA, 0) / base.vwEstado.length).toFixed(2)),
                        RENDA_MEDIA: Number((base.vwEstado.reduce((a, b) => a + b.RENDA_MEDIA, 0) / base.vwEstado.length).toFixed(2)),
                        TOTAL_MUNICIPIOS: base.vwMunicipio.length
                    }]
                };
            }

            if (s.includes('RANK() OVER')) {
                const mun = base.vwMunicipio.find(m => m.CODIGO_IBGE === Number(binds.ibge));
                if (!mun) return { rows: [] };
                const daUf = base.vwMunicipio.filter(m => m.UF === mun.UF).sort((a, b) => b.TAXA_DESEMPREGO - a.TAXA_DESEMPREGO);
                return {
                    rows: [{
                        ...mun,
                        POSICAO_UF: daUf.findIndex(m => m.CODIGO_IBGE === mun.CODIGO_IBGE) + 1,
                        TOTAL_UF: daUf.length,
                        MEDIA_UF: Number((daUf.reduce((a, b) => a + b.TAXA_DESEMPREGO, 0) / daUf.length).toFixed(2)),
                        MEDIA_BR: Number((base.vwMunicipio.reduce((a, b) => a + b.TAXA_DESEMPREGO, 0) / base.vwMunicipio.length).toFixed(2))
                    }]
                };
            }

            if (/vw_desemprego_estado/i.test(s)) {
                const rows = filtrarOrdenar(base.vwEstado, s, binds);
                return opts.outFormat === oracledb.OUT_FORMAT_OBJECT
                    ? { rows }
                    : { metaData: Object.keys(base.vwEstado[0]).map(name => ({ name })), rows: rows.map(r => Object.values(r)) };
            }

            if (/vw_desemprego_municipio/i.test(s)) {
                if (binds.ibge) {
                    const mun = base.vwMunicipio.find(m => m.CODIGO_IBGE === Number(binds.ibge));
                    return { rows: mun ? [mun] : [] };
                }
                const rows = filtrarOrdenar(base.vwMunicipio, s, binds);
                return opts.outFormat === oracledb.OUT_FORMAT_OBJECT
                    ? { rows }
                    : { metaData: Object.keys(base.vwMunicipio[0]).map(name => ({ name })), rows: rows.map(r => Object.values(r)) };
            }

            const err = new Error('Modo demo CSV: apenas views do mapa e chat estao simuladas sem Oracle.');
            err.errorNum = 942;
            throw err;
        },
        async close() {}
    };
}

// ===== MAPA: consulta sempre com o perfil mapa_app (so SELECT nas views) =====
async function mapaConsulta(res, sql, binds = {}, unico = false) {
    let conn;
    try {
        conn = await abrir('mapa_app');
        const r = await conn.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        const linhas = r.rows.map(l => Object.fromEntries(Object.entries(l).map(([k, v]) => [k.toLowerCase(), v])));
        if (unico) return linhas[0] ? json(res, linhas[0]) : (res.writeHead(404), res.end('{"erro":"municipio nao encontrado"}'));
        json(res, linhas);
    } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ erro: String(e.message).split('\n')[0] }));
    } finally {
        if (conn) await conn.close().catch(() => {});
    }
}

const server = http.createServer(async (req, res) => {

    // pagina
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/index'))) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
        return;
    }

    // teste de conexao do perfil (mostra o usuario no topo da pagina)
    if (req.method === 'POST' && req.url === '/api/testar') {
        const { perfil } = await lerCorpo(req);
        if (!PERFIS[perfil]) return json(res, { erro: 'perfil invalido' });
        let conn;
        try {
            conn = await abrir(perfil);
            const r = await conn.execute('SELECT USER FROM DUAL');
            json(res, { usuario: r.rows[0][0] });
        } catch (e) {
            json(res, { erro: String(e.message).split('\n')[0] });
        } finally {
            if (conn) await conn.close().catch(() => {});
        }
        return;
    }

    // listar uma tabela ou view
    if (req.method === 'POST' && req.url === '/api/listar') {
        const { perfil, objeto } = await lerCorpo(req);
        if (!PERFIS[perfil]) return json(res, { erro: 'perfil invalido' });
        const alvo = String(objeto || '').toUpperCase();
        if (!OBJETOS.includes(alvo)) return json(res, { erro: 'objeto invalido' });
        let conn;
        try {
            conn = await abrir(perfil);
            // se o perfil nao tiver permissao, o ORACLE devolve o erro aqui
            const r = await conn.execute('SELECT * FROM ' + DONO + '.' + alvo + ' FETCH FIRST 200 ROWS ONLY');
            json(res, {
                usuario: PERFIS[perfil].user,
                colunas: r.metaData.map(c => c.name),
                linhas: r.rows
            });
        } catch (e) {
            json(res, { erro: String(e.message).split('\n')[0], codigo: e.errorNum });
        } finally {
            if (conn) await conn.close().catch(() => {});
        }
        return;
    }

    // chamar a procedure corrigir_municipio
    if (req.method === 'POST' && req.url === '/api/corrigir') {
        const { perfil, ibge, campo, valor, analista } = await lerCorpo(req);
        if (perfil !== 'site_admin') {
            return json(res, { erro: 'so o site_admin pode corrigir (veja o Privilegios_IBGE.sql)' });
        }
        let conn;
        try {
            conn = await abrir(perfil);
            await conn.execute(
                'BEGIN ' + DONO + '.CORRIGIR_MUNICIPIO(:ibge, :campo, :valor, :analista); END;',
                { ibge: Number(ibge), campo: String(campo), valor: Number(valor), analista: String(analista || 'site_admin') }
            );
            json(res, { ok: true });
        } catch (e) {
            json(res, { erro: String(e.message).split('\n')[0], codigo: e.errorNum });
        } finally {
            if (conn) await conn.close().catch(() => {});
        }
        return;
    }

    // ===== MAPA =====
    if (req.method === 'GET' && req.url === '/mapa') {
        // a chave do Google fica em variavel de ambiente, nao no codigo: GOOGLE_MAPS_KEY=... node server.js
        const html = fs.readFileSync(path.join(__dirname, 'mapa.html'), 'utf8')
            .replace('__GOOGLE_MAPS_KEY__', process.env.GOOGLE_MAPS_KEY || '');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
    }

    let m;
    if (req.method === 'GET' && req.url === '/api/mapa/estados') {
        return mapaConsulta(res,
            'SELECT sigla, nome, regiao, populacao, taxa_media, renda_media, qtd_municipios FROM ' + DONO + '.vw_desemprego_estado');
    }
    if (req.method === 'GET' && (m = req.url.match(/^\/api\/mapa\/uf\/([A-Za-z]{2})$/))) {
        return mapaConsulta(res,
            'SELECT codigo_ibge, nome, taxa_desemprego, renda_media, populacao FROM ' + DONO + '.vw_desemprego_municipio WHERE uf = :uf',
            { uf: m[1].toUpperCase() });
    }
    if (req.method === 'GET' && (m = req.url.match(/^\/api\/mapa\/municipio\/(\d{7})$/))) {
        return mapaConsulta(res,
            'SELECT * FROM (SELECT codigo_ibge, nome, uf, regiao, populacao, renda_media, taxa_desemprego, ' +
            'RANK() OVER (PARTITION BY uf ORDER BY taxa_desemprego DESC) AS posicao_uf, ' +
            'COUNT(*) OVER (PARTITION BY uf) AS total_uf, ' +
            'ROUND(AVG(taxa_desemprego) OVER (PARTITION BY uf), 2) AS media_uf, ' +
            'ROUND(AVG(taxa_desemprego) OVER (), 2) AS media_br ' +
            'FROM ' + DONO + '.vw_desemprego_municipio) WHERE codigo_ibge = :ibge',
            { ibge: Number(m[1]) }, true);
    }

    // ===== CHATBOT IA COM FUNCOES DO MAPA =====
    if (req.method === 'POST' && req.url === '/api/chat') {
        return tratarChat(req, res);
    }

    res.writeHead(404);
    res.end('nao encontrado');
});

const ID_ESTADO_POR_UF = {
    RO: 11, AC: 12, AM: 13, RR: 14, PA: 15, AP: 16, TO: 17,
    MA: 21, PI: 22, CE: 23, RN: 24, PB: 25, PE: 26, AL: 27,
    SE: 28, BA: 29, MG: 31, ES: 32, RJ: 33, SP: 35, PR: 41,
    SC: 42, RS: 43, MS: 50, MT: 51, GO: 52, DF: 53
};

const CORES_NOME = {
    vermelho: '#ef4444', red: '#ef4444',
    azul: '#2563eb', blue: '#2563eb',
    verde: '#16a34a', green: '#16a34a',
    amarelo: '#eab308', yellow: '#eab308',
    laranja: '#f97316', orange: '#f97316',
    roxo: '#7c3aed', purple: '#7c3aed', violeta: '#7c3aed',
    rosa: '#ec4899', pink: '#ec4899',
    ciano: '#06b6d4', cyan: '#06b6d4',
    cinza: '#64748b', gray: '#64748b',
    preto: '#0f172a', black: '#0f172a'
};

function normalizarCor(cor) {
    const raw = String(cor || '').trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/i.test(raw) || /^#[0-9a-f]{3}$/i.test(raw)) return raw;
    return CORES_NOME[raw] || '#7c3aed';
}

function normalizarRegiao(regiao) {
    if (!regiao) return null;
    const chave = String(regiao).trim().toLowerCase().replace(/\s+/g, '-');
    const mapa = {
        norte: 'Norte',
        nordeste: 'Nordeste',
        sudeste: 'Sudeste',
        sul: 'Sul',
        'centro-oeste': 'Centro-Oeste',
        centrooeste: 'Centro-Oeste'
    };
    return mapa[chave] || String(regiao).trim();
}

async function consultaOracleRows(sql, binds = {}) {
    let conn;
    try {
        conn = await abrir('mapa_app');
        const r = await conn.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
        return r.rows.map(l => Object.fromEntries(Object.entries(l).map(([k, v]) => [k.toLowerCase(), v])));
    } finally {
        if (conn) await conn.close().catch(() => {});
    }
}

const CHAT_TOOLS = [
    {
        name: 'consultar_estados',
        description: 'Consulta dados agregados de desemprego, renda média, população e quantidade de municípios dos estados brasileiros (via view vw_desemprego_estado). Use antes de responder sobre estados ou antes de destacar estados por critérios de dados.',
        parameters: {
            type: 'OBJECT',
            properties: {
                regiao: { type: 'STRING', description: 'Filtrar por região: Norte, Nordeste, Sudeste, Sul ou Centro-Oeste' },
                taxa_min: { type: 'NUMBER', description: 'Taxa média de desemprego mínima (%)' },
                taxa_max: { type: 'NUMBER', description: 'Taxa média de desemprego máxima (%)' },
                renda_min: { type: 'NUMBER', description: 'Renda média mínima (R$)' },
                renda_max: { type: 'NUMBER', description: 'Renda média máxima (R$)' },
                ordenar_por: { type: 'STRING', description: 'Ordenação: taxa_desc, taxa_asc, renda_desc, renda_asc, populacao_desc, populacao_asc' },
                limite: { type: 'INTEGER', description: 'Quantidade máxima de estados (1 a 27)' }
            }
        }
    },
    {
        name: 'consultar_municipios',
        description: 'Consulta municípios brasileiros com taxa de desemprego, renda média e população (via view vw_desemprego_municipio). Use para rankings, buscas por nome ou filtros dentro de uma UF.',
        parameters: {
            type: 'OBJECT',
            properties: {
                uf: { type: 'STRING', description: 'Sigla do estado com 2 letras, ex: PE, SP, BA' },
                regiao: { type: 'STRING', description: 'Região: Norte, Nordeste, Sudeste, Sul ou Centro-Oeste' },
                nome_busca: { type: 'STRING', description: 'Parte do nome do município para buscar' },
                taxa_min: { type: 'NUMBER', description: 'Taxa de desemprego mínima (%)' },
                taxa_max: { type: 'NUMBER', description: 'Taxa de desemprego máxima (%)' },
                renda_min: { type: 'NUMBER', description: 'Renda média mínima (R$)' },
                renda_max: { type: 'NUMBER', description: 'Renda média máxima (R$)' },
                ordenar_por: { type: 'STRING', description: 'Ordenação: taxa_desc, taxa_asc, renda_desc, renda_asc, populacao_desc, populacao_asc' },
                limite: { type: 'INTEGER', description: 'Quantidade máxima de registros (1 a 30, padrão 15)' }
            }
        }
    },
    {
        name: 'consultar_resumo_regioes',
        description: 'Retorna o resumo comparativo entre as 5 regiões do Brasil (população total, taxa média de desemprego e renda média) e o total nacional.',
        parameters: {
            type: 'OBJECT',
            properties: {}
        }
    },
    {
        name: 'consultar_idhm_estado',
        description: 'Consulta a classificação do IDHM e a média de desemprego de um ou mais estados chamando as functions do Oracle (fn_classificar_idhm e fn_media_desemprego).',
        parameters: {
            type: 'OBJECT',
            properties: {
                siglas: {
                    type: 'ARRAY',
                    items: { type: 'STRING' },
                    description: 'Lista de siglas de UF, ex: ["PE", "SC", "SP"]'
                }
            },
            required: ['siglas']
        }
    },
    {
        name: 'destacar_estados',
        description: 'Pinta/destaca estados no mapa do Brasil com cores personalizadas e atualiza a legenda. Pode colorir vários grupos com cores diferentes na mesma chamada.',
        parameters: {
            type: 'OBJECT',
            properties: {
                grupos: {
                    type: 'ARRAY',
                    description: 'Grupos de estados e suas cores',
                    items: {
                        type: 'OBJECT',
                        properties: {
                            siglas: {
                                type: 'ARRAY',
                                items: { type: 'STRING' },
                                description: 'Siglas das UFs (ex: ["PE", "BA"])'
                            },
                            cor: { type: 'STRING', description: 'Cor em hexadecimal (ex: "#7c3aed", "#2563eb", "#ef4444", "#16a34a", "#f97316")' },
                            rotulo: { type: 'STRING', description: 'Rótulo curto para aparecer na legenda do mapa (ex: "Desemprego > 10%")' }
                        },
                        required: ['siglas', 'cor']
                    }
                },
                esmaecer_outros: { type: 'BOOLEAN', description: 'Se true (padrão), deixa os estados não destacados em cinza suave para dar foco aos escolhidos' },
                substituir: { type: 'BOOLEAN', description: 'Se true (padrão), limpa destaques anteriores antes de aplicar estes' }
            },
            required: ['grupos']
        }
    },
    {
        name: 'colorir_municipios_por_regra',
        description: 'PREFERIDA para colorir muitos municípios (ou um estado inteiro) por regra numérica: pinta todos os municípios de uma UF que atendam a comparações de taxa de desemprego, renda ou população, sem listar códigos IBGE. Abre o estado automaticamente.',
        parameters: {
            type: 'OBJECT',
            properties: {
                uf: { type: 'STRING', description: 'Sigla da UF com 2 letras, ex: SP, PE, MG' },
                regras: {
                    type: 'ARRAY',
                    description: 'Lista de regras de classificação em ordem de aplicação',
                    items: {
                        type: 'OBJECT',
                        properties: {
                            cor: { type: 'STRING', description: 'Cor em hexadecimal (ex: "#ef4444", "#2563eb")' },
                            rotulo: { type: 'STRING', description: 'Rótulo curto para a legenda (ex: "Maior que 6,97%")' },
                            taxa_maior_que: { type: 'NUMBER', description: 'Estritamente maior que esta taxa de desemprego (>)' },
                            taxa_min: { type: 'NUMBER', description: 'Maior ou igual a esta taxa de desemprego (>=)' },
                            taxa_menor_que: { type: 'NUMBER', description: 'Estritamente menor que esta taxa de desemprego (<)' },
                            taxa_max: { type: 'NUMBER', description: 'Menor ou igual a esta taxa de desemprego (<=)' },
                            renda_maior_que: { type: 'NUMBER', description: 'Renda média estritamente maior que (>)' },
                            renda_min: { type: 'NUMBER', description: 'Renda média maior ou igual a (>=)' },
                            renda_menor_que: { type: 'NUMBER', description: 'Renda média estritamente menor que (<)' },
                            renda_max: { type: 'NUMBER', description: 'Renda média menor ou igual a (<=)' },
                            populacao_min: { type: 'NUMBER', description: 'População maior ou igual a (>=)' },
                            populacao_max: { type: 'NUMBER', description: 'População menor ou igual a (<=)' }
                        },
                        required: ['cor', 'rotulo']
                    }
                },
                esmaecer_outros: { type: 'BOOLEAN', description: 'Se true (padrão), deixa municípios fora das regras em cinza' },
                substituir: { type: 'BOOLEAN', description: 'Se true (padrão), limpa destaques anteriores' }
            },
            required: ['uf', 'regras']
        }
    },
    {
        name: 'colorir_estados_por_regra',
        description: 'PREFERIDA para colorir estados do Brasil inteiro por comparação numérica (taxa de desemprego ou renda) sem precisar listar siglas manualmente.',
        parameters: {
            type: 'OBJECT',
            properties: {
                regiao: { type: 'STRING', description: 'Opcional: limitar às UFs de uma região' },
                regras: {
                    type: 'ARRAY',
                    items: {
                        type: 'OBJECT',
                        properties: {
                            cor: { type: 'STRING', description: 'Cor em hexadecimal' },
                            rotulo: { type: 'STRING', description: 'Rótulo curto para a legenda' },
                            taxa_maior_que: { type: 'NUMBER', description: 'Taxa média > valor' },
                            taxa_min: { type: 'NUMBER', description: 'Taxa média >= valor' },
                            taxa_menor_que: { type: 'NUMBER', description: 'Taxa média < valor' },
                            taxa_max: { type: 'NUMBER', description: 'Taxa média <= valor' },
                            renda_maior_que: { type: 'NUMBER', description: 'Renda média > valor' },
                            renda_min: { type: 'NUMBER', description: 'Renda média >= valor' },
                            renda_menor_que: { type: 'NUMBER', description: 'Renda média < valor' },
                            renda_max: { type: 'NUMBER', description: 'Renda média <= valor' }
                        },
                        required: ['cor', 'rotulo']
                    }
                },
                esmaecer_outros: { type: 'BOOLEAN', description: 'Se true (padrão), esmaece os estados fora das regras' },
                substituir: { type: 'BOOLEAN', description: 'Se true (padrão), limpa destaques anteriores' }
            },
            required: ['regras']
        }
    },
    {
        name: 'destacar_municipios',
        description: 'Pinta apenas poucos municípios específicos informando os códigos IBGE manualmente (ex: top 3 ou top 5). Para comparar ou colorir muitos municípios de um estado, use colorir_municipios_por_regra.',
        parameters: {
            type: 'OBJECT',
            properties: {
                uf: { type: 'STRING', description: 'Sigla da UF dos municípios (opcional; se informada, abre o estado no mapa)' },
                grupos: {
                    type: 'ARRAY',
                    items: {
                        type: 'OBJECT',
                        properties: {
                            codigos_ibge: {
                                type: 'ARRAY',
                                items: { type: 'INTEGER' },
                                description: 'Lista de códigos IBGE de 7 dígitos'
                            },
                            cor: { type: 'STRING', description: 'Cor em hexadecimal (ex: "#7c3aed")' },
                            rotulo: { type: 'STRING', description: 'Rótulo curto para a legenda' }
                        },
                        required: ['codigos_ibge', 'cor']
                    }
                },
                esmaecer_outros: { type: 'BOOLEAN', description: 'Se true (padrão), esmaece os demais municípios' },
                substituir: { type: 'BOOLEAN', description: 'Se true (padrão), limpa destaques anteriores de municípios' }
            },
            required: ['grupos']
        }
    },
    {
        name: 'abrir_estado',
        description: 'Faz drill-down no mapa para exibir os municípios de um estado específico.',
        parameters: {
            type: 'OBJECT',
            properties: {
                sigla: { type: 'STRING', description: 'Sigla da UF com 2 letras, ex: PE, MG, RS' }
            },
            required: ['sigla']
        }
    },
    {
        name: 'focar_municipio',
        description: 'Seleciona e abre o painel de detalhes de um município específico no mapa (carrega o estado automaticamente se necessário).',
        parameters: {
            type: 'OBJECT',
            properties: {
                codigo_ibge: { type: 'INTEGER', description: 'Código IBGE de 7 dígitos do município' }
            },
            required: ['codigo_ibge']
        }
    },
    {
        name: 'voltar_brasil',
        description: 'Retorna o mapa para a visão nacional (todos os estados do Brasil).',
        parameters: {
            type: 'OBJECT',
            properties: {
                limpar_destaques: { type: 'BOOLEAN', description: 'Se true, também remove cores personalizadas' }
            }
        }
    },
    {
        name: 'limpar_destaques',
        description: 'Remove todas as cores/destaques personalizados e restaura a escala padrão de desemprego do mapa.',
        parameters: {
            type: 'OBJECT',
            properties: {}
        }
    }
];

const CHAT_SYSTEM_PROMPT = [
    'Você é o assistente de dados e mapa do sistema IBGE_DESEMPREGO (Brasil).',
    'Responda sempre em português do Brasil, de forma clara, objetiva e concisa.',
    'REGRAS IMPORTANTES:',
    '1) Nunca invente números, taxas, rendas ou classificações de IDHM. Sempre consulte os dados reais usando as ferramentas de consulta antes de afirmar valores ou escolher estados/municípios por critérios numéricos.',
    '2) Quando o usuário pedir para pintar, destacar, colorir, mostrar no mapa, abrir um estado ou focar um município, execute as ferramentas visuais correspondentes (destacar_estados, destacar_municipios, colorir_municipios_por_regra, colorir_estados_por_regra, abrir_estado, focar_municipio, voltar_brasil, limpar_destaques).',
    '3) Para colorir vários municípios de um estado ou estados por faixa/comparação numérica (ex: maiores/menores que X), use SEMPRE colorir_municipios_por_regra ou colorir_estados_por_regra — nunca diga que há municípios demais para marcar.',
    '4) Prefira cores em hexadecimal bem contrastantes (ex: #2563eb azul, #ef4444 vermelho, #16a34a verde, #f97316 laranja, #7c3aed roxo, #eab308 amarelo, #06b6d4 ciano).',
    '5) Se o mapa estiver em uma UF e o usuário pedir para destacar estados do Brasil inteiro, chame voltar_brasil(limpar_destaques=false) e destacar_estados juntos.',
    '6) Lembre que você atua com perfil somente leitura (mapa_app): você não altera valores no banco de dados.'
].join('\n');

async function executarToolChat(nome, args, acoes) {
    const a = args || {};

    if (nome === 'consultar_estados') {
        const conds = [];
        const binds = {};
        const reg = normalizarRegiao(a.regiao);
        if (reg) { conds.push('UPPER(regiao) = UPPER(:regiao)'); binds.regiao = reg; }
        if (a.taxa_min != null) { conds.push('taxa_media >= :taxa_min'); binds.taxa_min = Number(a.taxa_min); }
        if (a.taxa_max != null) { conds.push('taxa_media <= :taxa_max'); binds.taxa_max = Number(a.taxa_max); }
        if (a.renda_min != null) { conds.push('renda_media >= :renda_min'); binds.renda_min = Number(a.renda_min); }
        if (a.renda_max != null) { conds.push('renda_media <= :renda_max'); binds.renda_max = Number(a.renda_max); }

        const ordemMapa = {
            taxa_desc: 'taxa_media DESC',
            taxa_asc: 'taxa_media ASC',
            renda_desc: 'renda_media DESC',
            renda_asc: 'renda_media ASC',
            populacao_desc: 'populacao DESC',
            populacao_asc: 'populacao ASC'
        };
        const orderBy = ordemMapa[a.ordenar_por] || 'taxa_media DESC';
        const limite = Math.max(1, Math.min(27, Number(a.limite) || 27));
        const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';
        const sql =
            'SELECT sigla, nome, regiao, populacao, taxa_media, renda_media, qtd_municipios FROM ' +
            DONO + '.vw_desemprego_estado' + where +
            ' ORDER BY ' + orderBy + ' FETCH FIRST ' + limite + ' ROWS ONLY';

        const estados = await consultaOracleRows(sql, binds);
        return { total: estados.length, estados };
    }

    if (nome === 'consultar_municipios') {
        const conds = [];
        const binds = {};
        if (a.uf) {
            const uf = String(a.uf).trim().toUpperCase();
            if (!ID_ESTADO_POR_UF[uf]) return { erro: 'UF inválida: ' + uf };
            conds.push('uf = :uf');
            binds.uf = uf;
        }
        const reg = normalizarRegiao(a.regiao);
        if (reg) { conds.push('UPPER(regiao) = UPPER(:regiao)'); binds.regiao = reg; }
        if (a.nome_busca) {
            conds.push('UPPER(nome) LIKE UPPER(:nome_busca)');
            binds.nome_busca = '%' + String(a.nome_busca).trim() + '%';
        }
        if (a.taxa_min != null) { conds.push('taxa_desemprego >= :taxa_min'); binds.taxa_min = Number(a.taxa_min); }
        if (a.taxa_max != null) { conds.push('taxa_desemprego <= :taxa_max'); binds.taxa_max = Number(a.taxa_max); }
        if (a.renda_min != null) { conds.push('renda_media >= :renda_min'); binds.renda_min = Number(a.renda_min); }
        if (a.renda_max != null) { conds.push('renda_media <= :renda_max'); binds.renda_max = Number(a.renda_max); }

        const ordemMapa = {
            taxa_desc: 'taxa_desemprego DESC',
            taxa_asc: 'taxa_desemprego ASC',
            renda_desc: 'renda_media DESC',
            renda_asc: 'renda_media ASC',
            populacao_desc: 'populacao DESC',
            populacao_asc: 'populacao ASC'
        };
        const orderBy = ordemMapa[a.ordenar_por] || 'taxa_desemprego DESC';
        const limite = Math.max(1, Math.min(30, Number(a.limite) || 15));
        const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';
        const sql =
            'SELECT codigo_ibge, nome, uf, regiao, populacao, renda_media, taxa_desemprego FROM ' +
            DONO + '.vw_desemprego_municipio' + where +
            ' ORDER BY ' + orderBy + ' FETCH FIRST ' + limite + ' ROWS ONLY';

        const municipios = await consultaOracleRows(sql, binds);
        return { total: municipios.length, municipios };
    }

    if (nome === 'consultar_resumo_regioes') {
        const regioes = await consultaOracleRows(
            'SELECT regiao, COUNT(*) AS qtd_estados, SUM(populacao) AS populacao_total, ' +
            'ROUND(AVG(taxa_media), 2) AS taxa_media, ROUND(AVG(renda_media), 2) AS renda_media, ' +
            'SUM(qtd_municipios) AS total_municipios ' +
            'FROM ' + DONO + '.vw_desemprego_estado GROUP BY regiao ORDER BY taxa_media DESC'
        );
        const brasil = await consultaOracleRows(
            'SELECT COUNT(*) AS qtd_estados, SUM(populacao) AS populacao_total, ' +
            'ROUND(AVG(taxa_media), 2) AS taxa_media, ROUND(AVG(renda_media), 2) AS renda_media, ' +
            'SUM(qtd_municipios) AS total_municipios FROM ' + DONO + '.vw_desemprego_estado'
        );
        return { brasil: brasil[0] || null, regioes };
    }

    if (nome === 'consultar_idhm_estado') {
        const lista = Array.isArray(a.siglas) ? a.siglas : [];
        const siglas = [...new Set(lista.map(s => String(s).trim().toUpperCase()).filter(s => ID_ESTADO_POR_UF[s]))];
        if (!siglas.length) return { erro: 'Nenhuma sigla de UF válida informada.' };

        let conn;
        try {
            conn = await abrir('mapa_app');
            const resultados = [];
            for (const uf of siglas) {
                const r = await conn.execute(
                    'SELECT ' + DONO + '.fn_classificar_idhm(:id) AS classificacao_idhm, ' +
                    DONO + '.fn_media_desemprego(:id) AS media_desemprego FROM DUAL',
                    { id: ID_ESTADO_POR_UF[uf] },
                    { outFormat: oracledb.OUT_FORMAT_OBJECT }
                );
                if (r.rows[0]) {
                    resultados.push({
                        uf,
                        classificacao_idhm: r.rows[0].CLASSIFICACAO_IDHM,
                        media_desemprego: r.rows[0].MEDIA_DESEMPREGO
                    });
                }
            }
            return { resultados };
        } finally {
            if (conn) await conn.close().catch(() => {});
        }
    }

    if (nome === 'destacar_estados') {
        const gruposRaw = Array.isArray(a.grupos) ? a.grupos : [];
        const grupos = [];
        for (const g of gruposRaw) {
            const siglas = [...new Set((Array.isArray(g.siglas) ? g.siglas : [])
                .map(s => String(s).trim().toUpperCase())
                .filter(s => ID_ESTADO_POR_UF[s]))];
            if (siglas.length) {
                grupos.push({
                    siglas,
                    cor: normalizarCor(g.cor),
                    rotulo: g.rotulo ? String(g.rotulo).slice(0, 60) : siglas.join(', ')
                });
            }
        }
        if (!grupos.length) return { erro: 'Nenhuma UF válida para destacar.' };
        const acao = {
            tipo: 'destacar_estados',
            grupos,
            esmaecer_outros: a.esmaecer_outros !== false,
            substituir: a.substituir !== false
        };
        acoes.push(acao);
        return { ok: true, acao };
    }

    if (nome === 'destacar_municipios') {
        const uf = a.uf ? String(a.uf).trim().toUpperCase() : null;
        if (uf && !ID_ESTADO_POR_UF[uf]) return { erro: 'UF inválida: ' + uf };
        const gruposRaw = Array.isArray(a.grupos) ? a.grupos : [];
        const grupos = [];
        for (const g of gruposRaw) {
            const cods = [...new Set((Array.isArray(g.codigos_ibge) ? g.codigos_ibge : [])
                .map(c => Number(c))
                .filter(c => Number.isInteger(c) && c >= 1000000 && c <= 9999999))];
            if (cods.length) {
                grupos.push({
                    codigos_ibge: cods,
                    cor: normalizarCor(g.cor),
                    rotulo: g.rotulo ? String(g.rotulo).slice(0, 60) : cods.length + ' município(s)'
                });
            }
        }
        if (!grupos.length) return { erro: 'Nenhum código IBGE válido para destacar.' };
        const acao = {
            tipo: 'destacar_municipios',
            uf,
            grupos,
            esmaecer_outros: a.esmaecer_outros !== false,
            substituir: a.substituir !== false
        };
        acoes.push(acao);
        return { ok: true, acao };
    }

    if (nome === 'colorir_municipios_por_regra') {
        const uf = a.uf ? String(a.uf).trim().toUpperCase() : null;
        if (!uf || !ID_ESTADO_POR_UF[uf]) return { erro: 'Informe uma UF válida (ex: SP).' };
        const regras = Array.isArray(a.regras) ? a.regras : [];
        if (!regras.length) return { erro: 'Informe ao menos uma regra em regras[].' };

        const linhas = await consultaOracleRows(
            'SELECT codigo_ibge, nome, uf, populacao, renda_media, taxa_desemprego FROM ' +
            DONO + '.vw_desemprego_municipio WHERE uf = :uf',
            { uf }
        );

        const atende = (m, r) => {
            if (r.taxa_maior_que != null && !(m.taxa_desemprego > Number(r.taxa_maior_que))) return false;
            if (r.taxa_min != null && !(m.taxa_desemprego >= Number(r.taxa_min))) return false;
            if (r.taxa_menor_que != null && !(m.taxa_desemprego < Number(r.taxa_menor_que))) return false;
            if (r.taxa_max != null && !(m.taxa_desemprego <= Number(r.taxa_max))) return false;
            if (r.renda_maior_que != null && !(m.renda_media > Number(r.renda_maior_que))) return false;
            if (r.renda_min != null && !(m.renda_media >= Number(r.renda_min))) return false;
            if (r.renda_menor_que != null && !(m.renda_media < Number(r.renda_menor_que))) return false;
            if (r.renda_max != null && !(m.renda_media <= Number(r.renda_max))) return false;
            if (r.populacao_min != null && !(m.populacao >= Number(r.populacao_min))) return false;
            if (r.populacao_max != null && !(m.populacao <= Number(r.populacao_max))) return false;
            return true;
        };

        const grupos = [];
        const resumo = [];
        const usados = new Set();
        for (const r of regras) {
            const cor = normalizarCor(r.cor);
            const rotulo = r.rotulo ? String(r.rotulo).slice(0, 60) : 'Filtro';
            const codigos = [];
            for (const m of linhas) {
                if (!usados.has(m.codigo_ibge) && atende(m, r)) {
                    usados.add(m.codigo_ibge);
                    codigos.push(m.codigo_ibge);
                }
            }
            if (codigos.length) {
                grupos.push({ codigos_ibge: codigos, cor, rotulo: rotulo + ' (' + codigos.length + ')' });
            }
            resumo.push({ rotulo, cor, quantidade: codigos.length });
        }

        if (!grupos.length) return { ok: false, mensagem: 'Nenhum município atendeu às regras informadas.', total_uf: linhas.length };
        acoes.push({
            tipo: 'destacar_municipios',
            uf,
            grupos,
            esmaecer_outros: a.esmaecer_outros !== false,
            substituir: a.substituir !== false
        });
        return { ok: true, uf, total_municipios_uf: linhas.length, resumo };
    }

    if (nome === 'colorir_estados_por_regra') {
        const regras = Array.isArray(a.regras) ? a.regras : [];
        if (!regras.length) return { erro: 'Informe ao menos uma regra em regras[].' };
        const reg = normalizarRegiao(a.regiao);
        const binds = {};
        let sql = 'SELECT sigla, nome, regiao, populacao, taxa_media, renda_media FROM ' + DONO + '.vw_desemprego_estado';
        if (reg) { sql += ' WHERE UPPER(regiao) = UPPER(:regiao)'; binds.regiao = reg; }
        const linhas = await consultaOracleRows(sql, binds);

        const atende = (e, r) => {
            if (r.taxa_maior_que != null && !(e.taxa_media > Number(r.taxa_maior_que))) return false;
            if (r.taxa_min != null && !(e.taxa_media >= Number(r.taxa_min))) return false;
            if (r.taxa_menor_que != null && !(e.taxa_media < Number(r.taxa_menor_que))) return false;
            if (r.taxa_max != null && !(e.taxa_media <= Number(r.taxa_max))) return false;
            if (r.renda_maior_que != null && !(e.renda_media > Number(r.renda_maior_que))) return false;
            if (r.renda_min != null && !(e.renda_media >= Number(r.renda_min))) return false;
            if (r.renda_menor_que != null && !(e.renda_media < Number(r.renda_menor_que))) return false;
            if (r.renda_max != null && !(e.renda_media <= Number(r.renda_max))) return false;
            return true;
        };

        const grupos = [];
        const resumo = [];
        const usados = new Set();
        for (const r of regras) {
            const cor = normalizarCor(r.cor);
            const rotulo = r.rotulo ? String(r.rotulo).slice(0, 60) : 'Filtro';
            const siglas = [];
            for (const e of linhas) {
                if (!usados.has(e.sigla) && atende(e, r)) {
                    usados.add(e.sigla);
                    siglas.push(e.sigla);
                }
            }
            if (siglas.length) {
                grupos.push({ siglas, cor, rotulo: rotulo + ' (' + siglas.length + ')' });
            }
            resumo.push({ rotulo, cor, quantidade: siglas.length, siglas });
        }

        if (!grupos.length) return { ok: false, mensagem: 'Nenhum estado atendeu às regras informadas.' };
        acoes.push({
            tipo: 'destacar_estados',
            grupos,
            esmaecer_outros: a.esmaecer_outros !== false,
            substituir: a.substituir !== false
        });
        return { ok: true, resumo };
    }

    if (nome === 'abrir_estado') {
        const sigla = String(a.sigla || '').trim().toUpperCase();
        if (!ID_ESTADO_POR_UF[sigla]) return { erro: 'UF inválida: ' + sigla };
        const acao = { tipo: 'abrir_estado', sigla };
        acoes.push(acao);
        return { ok: true, acao };
    }

    if (nome === 'focar_municipio') {
        const ibge = Number(a.codigo_ibge);
        if (!Number.isInteger(ibge)) return { erro: 'Código IBGE inválido.' };
        const rows = await consultaOracleRows(
            'SELECT codigo_ibge, nome, uf FROM ' + DONO + '.vw_desemprego_municipio WHERE codigo_ibge = :ibge',
            { ibge }
        );
        if (!rows[0]) return { erro: 'Município não encontrado para o código IBGE ' + ibge };
        const acao = { tipo: 'focar_municipio', codigo_ibge: rows[0].codigo_ibge, uf: rows[0].uf, nome: rows[0].nome };
        acoes.push(acao);
        return { ok: true, acao };
    }

    if (nome === 'voltar_brasil') {
        const acao = { tipo: 'voltar_brasil', limpar_destaques: Boolean(a.limpar_destaques) };
        acoes.push(acao);
        return { ok: true, acao };
    }

    if (nome === 'limpar_destaques') {
        const acao = { tipo: 'limpar_destaques' };
        acoes.push(acao);
        return { ok: true, acao };
    }

    return { erro: 'Função desconhecida: ' + nome };
}

async function chamarGemini(contents) {
    const modelos = [...new Set(GEMINI_MODELS)];
    let ultimoErro = null;

    for (const model of modelos) {
        const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
            encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(GEMINI_API_KEY);

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 25000);
        try {
            const resp = await fetch(url, {
                method: 'POST',
                signal: ctrl.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: CHAT_SYSTEM_PROMPT }] },
                    contents,
                    tools: [{ functionDeclarations: CHAT_TOOLS }],
                    generationConfig: { temperature: 0.2, maxOutputTokens: 1024 }
                })
            });

            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data.candidates && data.candidates[0]) {
                return { model, data };
            }

            const msg = data?.error?.message || ('HTTP ' + resp.status);
            ultimoErro = { status: resp.status, message: msg, model };

            // Em modelos gratuitos/restritos, 404/429/503 aciona fallback para o próximo modelo da lista
            if (resp.status === 404 || resp.status === 429 || resp.status === 503) {
                await new Promise(r => setTimeout(r, 400));
                continue;
            }
            const err = new Error(msg);
            err.fatal = true;
            throw err;
        } catch (err) {
            if (err.fatal) throw err;
            ultimoErro = {
                status: err.name === 'AbortError' ? 504 : 500,
                message: err.name === 'AbortError' ? 'Tempo esgotado aguardando o modelo ' + model : err.message,
                model
            };
        } finally {
            clearTimeout(timer);
        }
    }

    throw new Error(
        'Não foi possível obter resposta da IA (' +
        (ultimoErro ? ultimoErro.model + ': ' + ultimoErro.message : 'sem modelos disponíveis') +
        ').'
    );
}

async function tratarChat(req, res) {
    try {
        if (!GEMINI_API_KEY) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ erro: 'Chave da IA não configurada. Cole sua chave em GEMINI_API_KEY no topo do web/server.js ou defina a variável de ambiente GEMINI_API_KEY.' }));
        }
        const corpo = await lerCorpo(req);
        const mensagem = String(corpo.mensagem || '').trim();
        if (!mensagem) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ erro: 'Envie uma mensagem.' }));
        }

        const contexto = corpo.contexto_mapa && typeof corpo.contexto_mapa === 'object' ? corpo.contexto_mapa : {};
        const ctxTexto = '[Estado atual do mapa: nivel=' + (contexto.nivel || 'BR') +
            (contexto.uf_atual ? ', uf=' + contexto.uf_atual : '') +
            (contexto.selecionada ? ', selecionada=' + contexto.selecionada : '') + ']\n';

        const historicoRaw = Array.isArray(corpo.historico) ? corpo.historico.slice(-8) : [];
        const contents = [];
        for (const item of historicoRaw) {
            if (!item || !item.texto) continue;
            const role = item.papel === 'model' ? 'model' : 'user';
            contents.push({ role, parts: [{ text: String(item.texto).slice(0, 1500) }] });
        }
        contents.push({ role: 'user', parts: [{ text: ctxTexto + mensagem }] });

        const acoes = [];
        let modeloUsado = null;
        let textoFinal = '';

        for (let turno = 0; turno < 6; turno++) {
            const { model, data } = await chamarGemini(contents);
            modeloUsado = model;
            const candidate = data.candidates[0];
            const modelContent = candidate.content || { role: 'model', parts: [] };
            const parts = Array.isArray(modelContent.parts) ? modelContent.parts : [];

            const chamadas = parts.filter(p => p && p.functionCall);
            if (!chamadas.length) {
                textoFinal = parts.filter(p => p && p.text).map(p => p.text).join('\n').trim();
                break;
            }

            // Preserva exatamente os parts retornados (incluindo thoughtSignature do Gemini)
            contents.push({ role: 'model', parts });

            const respostasTool = [];
            for (const part of chamadas) {
                const fc = part.functionCall;
                let resultado;
                try {
                    resultado = await executarToolChat(fc.name, fc.args, acoes);
                } catch (e) {
                    resultado = { erro: String(e.message).split('\n')[0] };
                }
                const fnResp = {
                    name: fc.name,
                    response: resultado
                };
                if (fc.id) fnResp.id = fc.id;
                respostasTool.push({ functionResponse: fnResp });
            }

            contents.push({ role: 'user', parts: respostasTool });
        }

        if (!textoFinal && acoes.length) {
            textoFinal = 'Pronto! Apliquei as alterações solicitadas no mapa.';
        } else if (!textoFinal) {
            textoFinal = 'Não consegui gerar uma resposta completa desta vez. Tente reformular a pergunta.';
        }

        json(res, { resposta: textoFinal, acoes, modelo: modeloUsado });
    } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ erro: String(e.message).split('\n')[0] }));
    }
}

const PORT = Number(process.env.PORT) || 3000;
server.listen(PORT, () => console.log('painel no ar: http://localhost:' + PORT + (MODO_DEMO ? ' [MODO DEMO CSV - sem Oracle]' : '')));
