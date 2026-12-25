// Guias de leitura de quadrinhos: curadoria inicial para iniciantes, parser de texto e parser .cbl (XML).

const MAX_IMPORT_ITEMS = 600;

function expandRange(series, year, spec, { arc = null, arcOrder = 0, optional = false, note = null, collectedIn = null, title = null } = {}, maxItems = Infinity) {
  const out = [];
  let truncated = false;
  const raw = String(spec || '').trim();
  if (!raw) return { items: out, truncated };
  for (const token of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (out.length >= maxItems) {
      truncated = true;
      break;
    }
    const range = token.match(/^(\d+)\s*[-–]\s*(\d+)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (end >= start && end - start <= 250) {
        for (let n = start; n <= end; n++) {
          if (out.length >= maxItems) {
            truncated = true;
            break;
          }
          out.push({
            arc,
            arc_order: arcOrder,
            series_name: series,
            series_year: year,
            issue_number: String(n),
            title,
            collected_in: collectedIn,
            optional,
            note,
          });
        }
        if (truncated) break;
        continue;
      }
    }
    out.push({
      arc,
      arc_order: arcOrder,
      series_name: series,
      series_year: year,
      issue_number: token.replace(/^#/, ''),
      title,
      collected_in: collectedIn,
      optional,
      note,
    });
  }
  return { items: out, truncated };
}

function buildPresetArcs(arcs) {
  const items = [];
  arcs.forEach((arcDef, arcOrder) => {
    for (const entry of arcDef.entries) {
      items.push(...expandRange(entry.series, entry.year ?? null, entry.issues, {
        arc: arcDef.name,
        arcOrder,
        optional: !!entry.optional,
        note: entry.note ?? null,
        collectedIn: entry.collected_in ?? null,
        title: entry.title ?? null,
      }).items);
    }
  });
  return items;
}

export const COMIC_GLOSSARY = [
  {
    term: 'Edição avulsa (issue)',
    summary: 'O gibi mensal tradicional, identificado por #1, #2, #3... Costuma ter de 22 a 36 páginas e lê-se em 10 a 15 minutos.',
  },
  {
    term: 'Ano entre parênteses',
    summary: 'Séries como Avengers ou Fantastic Four recomeçam do #1 várias vezes. O ano — como Avengers (2012) — diz exatamente qual fase é aquela.',
  },
  {
    term: 'Encadernado (TPB / Capa Dura)',
    summary: 'Um livro que reúne de 4 a 12 edições avulsas em sequência. Nos Estados Unidos chamam de Trade Paperback (TPB).',
  },
  {
    term: 'Omnibus / Edição Integral',
    summary: 'Um volume grande (geralmente 600 a 1.200 páginas) que junta dezenas de edições de uma fase inteira em um só livro.',
  },
  {
    term: 'Fase (run) e Arco',
    summary: 'Arco é uma história contínua de algumas edições. Fase (ou run) é todo o período de um mesmo roteirista num título — como a fase do Jonathan Hickman.',
  },
  {
    term: 'Ordem de leitura e opcionais (*)',
    summary: 'Em grandes sagas da Marvel e DC, duas ou três séries se alternam edição por edição. Itens marcados como opcionais expandem o universo, mas podem ser pulados sem perder a trama principal.',
  },
];

export const PRESET_GUIDES = [
  {
    slug: 'hickman-secret-wars',
    title: 'Saga Guerras Secretas (Jonathan Hickman)',
    subtitle: 'Marvel · 2009–2016',
    description: 'A grande saga construída por Jonathan Hickman ao longo de 7 anos na Marvel, conectando S.H.I.E.L.D., Quarteto Fantástico, Universo Ultimate, Vingadores e Novos Vingadores até o colapso do multiverso em Guerras Secretas (2015).',
    publisher: 'Marvel',
    creator: 'Jonathan Hickman',
    characters: ['Doutor Destino', 'Quarteto Fantástico', 'Vingadores', 'Illuminati', 'S.H.I.E.L.D.', 'Thanos', 'Universo Ultimate'],
    items: buildPresetArcs([
      {
        name: 'S.H.I.E.L.D.',
        entries: [
          { series: 'S.H.I.E.L.D.', year: 2010, issues: '1-6', collected_in: 'S.H.I.E.L.D.: Architects of Forever' },
          { series: 'S.H.I.E.L.D.: Infinity', year: 2011, issues: '1', title: 'S.H.I.E.L.D.: Infinity (especial #0)', note: 'Especial avulso listado como #0 na ordem de leitura', collected_in: 'S.H.I.E.L.D.: The Human Machine' },
          { series: 'S.H.I.E.L.D.', year: 2011, issues: '1-6', collected_in: 'S.H.I.E.L.D.: The Human Machine' },
        ],
      },
      {
        name: 'Secret Warriors',
        entries: [
          { series: 'Mighty Avengers', year: 2007, issues: '13, 18', optional: true, note: 'Opcional · não escrito por Hickman' },
          { series: 'Dark Reign: New Nation', year: 2008, issues: '1' },
          { series: 'Secret Warriors', year: 2009, issues: '1-9' },
          { series: 'Dark Reign: The List - Secret Warriors', year: 2009, issues: '1', note: 'Edição especial de Secret Warriors' },
          { series: 'Secret Warriors', year: 2009, issues: '10-16' },
          { series: 'Siege: Secret Warriors', year: 2010, issues: '1' },
          { series: 'Secret Warriors', year: 2009, issues: '17-28' },
        ],
      },
      {
        name: 'Fantastic Four & FF',
        entries: [
          { series: 'Dark Reign: Fantastic Four', year: 2009, issues: '1-5', note: 'Prólogo da fase do Hickman no Quarteto' },
          { series: 'Fantastic Four', year: 1998, issues: '570-588' },
          { series: 'FF', year: 2011, issues: '1-11', note: 'Fundação Futuro · grande foco em Reed Richards e Doutor Destino' },
          { series: 'Fantastic Four', year: 1998, issues: '600' },
          { series: 'FF', year: 2011, issues: '12' },
          { series: 'Fantastic Four', year: 1998, issues: '601' },
          { series: 'FF', year: 2011, issues: '13' },
          { series: 'Fantastic Four', year: 1998, issues: '602' },
          { series: 'FF', year: 2011, issues: '14' },
          { series: 'Fantastic Four', year: 1998, issues: '603' },
          { series: 'FF', year: 2011, issues: '15' },
          { series: 'Fantastic Four', year: 1998, issues: '604' },
          { series: 'FF', year: 2011, issues: '16' },
          { series: 'Fantastic Four', year: 1998, issues: '605-606' },
          { series: 'Fantastic Four', year: 1998, issues: '605.1' },
          { series: 'FF', year: 2011, issues: '17-18' },
          { series: 'Fantastic Four', year: 1998, issues: '607-608' },
          { series: 'FF', year: 2011, issues: '19-21' },
          { series: 'Fantastic Four', year: 1998, issues: '609-610' },
          { series: 'FF', year: 2011, issues: '22' },
          { series: 'Fantastic Four', year: 1998, issues: '611' },
          { series: 'FF', year: 2011, issues: '23' },
        ],
      },
      {
        name: 'Ultimate Universe',
        entries: [
          { series: 'Ultimate Thor', year: 2010, issues: '1-4' },
          { series: 'Ultimate Fallout', year: 2011, issues: '2-6', note: 'Leia apenas as histórias escritas por Jonathan Hickman' },
          { series: 'Ultimate Comics: Hawkeye', year: 2011, issues: '1-4' },
          { series: 'Ultimate Comics: Ultimates', year: 2011, issues: '1-12', note: 'Apresenta o Criador (Maker), peça-chave de Guerras Secretas' },
        ],
      },
      {
        name: 'Avengers World',
        entries: [
          { series: 'Avengers', year: 2012, issues: '1-3' },
          { series: 'New Avengers', year: 2013, issues: '1-3', note: 'Introduz as Incursões e os Illuminati' },
          { series: 'Avengers', year: 2012, issues: '4-5' },
          { series: 'New Avengers', year: 2013, issues: '4-6' },
          { series: 'Avengers', year: 2012, issues: '6-13' },
          { series: 'New Avengers', year: 2013, issues: '7' },
        ],
      },
      {
        name: 'Infinity',
        entries: [
          { series: 'Avengers', year: 2012, issues: '14-17' },
          { series: 'New Avengers', year: 2013, issues: '8' },
          { series: 'Infinity', year: 2013, issues: '1' },
          { series: 'Avengers', year: 2012, issues: '18' },
          { series: 'New Avengers', year: 2013, issues: '9' },
          { series: 'Infinity', year: 2013, issues: '2' },
          { series: 'Avengers', year: 2012, issues: '19' },
          { series: 'New Avengers', year: 2013, issues: '10' },
          { series: 'Infinity', year: 2013, issues: '3' },
          { series: 'Avengers', year: 2012, issues: '20' },
          { series: 'Infinity', year: 2013, issues: '4' },
          { series: 'Avengers', year: 2012, issues: '21' },
          { series: 'New Avengers', year: 2013, issues: '11' },
          { series: 'Infinity', year: 2013, issues: '5' },
          { series: 'Avengers', year: 2012, issues: '22-23' },
          { series: 'Infinity', year: 2013, issues: '6' },
          { series: 'New Avengers', year: 2013, issues: '12' },
        ],
      },
      {
        name: 'The Incursions',
        entries: [
          { series: 'Avengers World', year: 2014, issues: '1-5', optional: true, note: 'Opcional · coescrito por Jonathan Hickman e Nick Spencer' },
          { series: 'Avengers World', year: 2014, issues: '6-14', optional: true, note: 'Opcional · não escrito por Hickman' },
          { series: 'Avengers', year: 2012, issues: '24' },
          { series: 'New Avengers', year: 2013, issues: '13-15' },
          { series: 'Avengers', year: 2012, issues: '25-28' },
          { series: 'New Avengers', year: 2013, issues: '16-17' },
          { series: 'Avengers', year: 2012, issues: '29-34' },
          { series: 'New Avengers', year: 2013, issues: '18-23' },
          { series: 'New Avengers Annual', year: 2014, issues: '1', optional: true, note: 'Opcional · não escrito por Hickman' },
          { series: 'Avengers', year: 2012, issues: '34.1', optional: true, note: 'Opcional · não escrito por Hickman' },
          { series: 'Avengers', year: 2012, issues: '34.2', optional: true, note: 'Opcional · não escrito por Hickman' },
          { series: 'Avengers World', year: 2014, issues: '15-16', optional: true, note: 'Opcional · não escrito por Hickman' },
        ],
      },
      {
        name: 'Time Runs Out',
        entries: [
          { series: 'Avengers', year: 2012, issues: '35' },
          { series: 'New Avengers', year: 2013, issues: '24' },
          { series: 'Avengers', year: 2012, issues: '36' },
          { series: 'New Avengers', year: 2013, issues: '25' },
          { series: 'Avengers', year: 2012, issues: '37' },
          { series: 'New Avengers', year: 2013, issues: '26' },
          { series: 'Avengers', year: 2012, issues: '38' },
          { series: 'New Avengers', year: 2013, issues: '27' },
          { series: 'Avengers', year: 2012, issues: '39' },
          { series: 'New Avengers', year: 2013, issues: '28' },
          { series: 'Avengers', year: 2012, issues: '40' },
          { series: 'New Avengers', year: 2013, issues: '29' },
          { series: 'Avengers', year: 2012, issues: '41' },
          { series: 'New Avengers', year: 2013, issues: '30' },
          { series: 'Avengers', year: 2012, issues: '42' },
          { series: 'New Avengers', year: 2013, issues: '31-32' },
          { series: 'Avengers', year: 2012, issues: '43' },
          { series: 'New Avengers', year: 2013, issues: '33' },
          { series: 'Avengers', year: 2012, issues: '44' },
          { series: 'Avengers World', year: 2014, issues: '17-21', optional: true, note: 'Opcional · não escrito por Hickman' },
        ],
      },
      {
        name: 'Secret Wars',
        entries: [
          { series: 'Free Comic Book Day 2015: Secret Wars', year: 2015, issues: '0', note: 'Prólogo gratuito de Guerras Secretas' },
          { series: 'Secret Wars', year: 2015, issues: '1-9', collected_in: 'Secret Wars (2015)' },
        ],
      },
    ]),
  },
  {
    slug: 'doctor-doom-essentials',
    title: 'Doutor Destino — Essenciais',
    subtitle: 'Marvel · Guia paralelo para conhecer o vilão',
    description: 'As histórias fundamentais para entender Victor von Doom: sua origem na Latvéria, o código de honra, a obsessão por Reed Richards e o peso dele em Guerras Secretas. Os três primeiros arcos podem ser lidos antes ou em paralelo à saga do Hickman.',
    publisher: 'Marvel',
    creator: 'Vários autores',
    characters: ['Doutor Destino', 'Quarteto Fantástico', 'Doutor Estranho'],
    items: buildPresetArcs([
      {
        name: 'Origem definitiva',
        entries: [
          { series: 'Books of Doom', year: 2005, issues: '1-6', collected_in: 'Doctor Doom: Books of Doom', note: 'Melhor porta de entrada moderna para entender o Destino (Ed Brubaker)' },
        ],
      },
      {
        name: 'Clássicos obrigatórios',
        entries: [
          { series: 'Fantastic Four', year: 1961, issues: '5', optional: true, note: 'Opcional · 1ª aparição histórica (Stan Lee & Jack Kirby)' },
          { series: 'Fantastic Four Annual', year: 1963, issues: '2', optional: true, note: 'Opcional · origem clássica nos anos 60' },
          { series: 'Doctor Strange & Doctor Doom: Triumph and Torment', year: 1989, issues: '1', title: 'Triunfo e Tormento', note: 'Graphic novel autocontida: Destino e Doutor Estranho descem ao Inferno' },
        ],
      },
      {
        name: 'A rivalidade com Reed Richards',
        entries: [
          { series: 'Fantastic Four', year: 1998, issues: '67-70', collected_in: 'Fantastic Four: Unthinkable', note: 'Arco "Inimaginável" (Mark Waid): mostra o lado mais implacável do Destino' },
          { series: 'Fantastic Four', year: 1998, issues: '500', collected_in: 'Fantastic Four: Unthinkable', note: 'Conclusão de "Inimaginável" (numeração voltou para #500)' },
        ],
      },
      {
        name: 'Depois de Guerras Secretas',
        entries: [
          { series: 'Infamous Iron Man', year: 2016, issues: '1-12', optional: true, note: 'Leia só depois de Secret Wars (2015) · consequência direta do final da saga' },
          { series: 'Doctor Doom', year: 2019, issues: '1-10', optional: true, note: 'Série solo moderna de Christopher Cantwell' },
        ],
      },
    ]),
  },
  {
    slug: 'xmen-starter',
    title: 'X-Men — Porta de entrada',
    subtitle: 'Marvel · Clássicos, era moderna e Krakoa',
    description: 'Um caminho enxuto para conhecer os X-Men sem se perder em 60 anos de cronologia: os marcos clássicos de Chris Claremont, duas fases modernas acessíveis e a revolução de Krakoa (escrita pelo mesmo Jonathan Hickman de Guerras Secretas).',
    publisher: 'Marvel',
    creator: 'Chris Claremont, Joss Whedon, Jonathan Hickman',
    characters: ['X-Men', 'Wolverine', 'Ciclope', 'Jean Grey', 'Magneto', 'Professor Xavier'],
    items: buildPresetArcs([
      {
        name: 'Clássicos essenciais (Claremont)',
        entries: [
          { series: 'Giant-Size X-Men', year: 1975, issues: '1', note: 'Estreia da formação clássica (Wolverine, Tempestade, Noturno, Colossus)' },
          { series: 'X-Men: God Loves, Man Kills', year: 1982, issues: '1', title: 'Deus Ama, o Homem Mata', note: 'Graphic novel autocontida · uma das melhores portas de entrada dos X-Men' },
          { series: 'Uncanny X-Men', year: 1963, issues: '129-137', collected_in: 'A Saga da Fênix Negra', note: 'A Saga da Fênix Negra' },
          { series: 'Uncanny X-Men', year: 1963, issues: '141-142', collected_in: 'Dias de um Futuro Esquecido', note: 'Dias de um Futuro Esquecido' },
        ],
      },
      {
        name: 'Era moderna acessível',
        entries: [
          { series: 'New X-Men', year: 2001, issues: '114-116', collected_in: 'Novos X-Men: E de Extinção', note: 'Arco "E de Extinção" (Grant Morrison)' },
          { series: 'Astonishing X-Men', year: 2004, issues: '1-6', collected_in: 'Surpreendentes X-Men: Superdotados', note: 'Arco "Superdotados" (Joss Whedon) · leitura muito fluida para iniciantes' },
        ],
      },
      {
        name: 'Era Krakoa (Jonathan Hickman)',
        entries: [
          { series: 'House of X', year: 2019, issues: '1', collected_in: 'Dinastia X / Potências de X', note: 'Ordem oficial alternada de Dinastia X e Potências de X' },
          { series: 'Powers of X', year: 2019, issues: '1', collected_in: 'Dinastia X / Potências de X' },
          { series: 'House of X', year: 2019, issues: '2', collected_in: 'Dinastia X / Potências de X' },
          { series: 'Powers of X', year: 2019, issues: '2', collected_in: 'Dinastia X / Potências de X' },
          { series: 'Powers of X', year: 2019, issues: '3', collected_in: 'Dinastia X / Potências de X' },
          { series: 'House of X', year: 2019, issues: '3', collected_in: 'Dinastia X / Potências de X' },
          { series: 'House of X', year: 2019, issues: '4', collected_in: 'Dinastia X / Potências de X' },
          { series: 'Powers of X', year: 2019, issues: '4', collected_in: 'Dinastia X / Potências de X' },
          { series: 'House of X', year: 2019, issues: '5', collected_in: 'Dinastia X / Potências de X' },
          { series: 'Powers of X', year: 2019, issues: '5', collected_in: 'Dinastia X / Potências de X' },
          { series: 'House of X', year: 2019, issues: '6', collected_in: 'Dinastia X / Potências de X' },
          { series: 'Powers of X', year: 2019, issues: '6', collected_in: 'Dinastia X / Potências de X' },
        ],
      },
    ]),
  },
];

// Parser de lista de texto simples no estilo da comunidade:
//   # Arco: Avengers World
//   Avengers (2012) #1-3
//   Mighty Avengers (2007) #13, 18*
//   Ultimate Fallout (2011) #2-6 | Só histórias do Hickman
export function parseReadingOrderText(text) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];
  let truncated = false;
  let currentArc = null;
  let arcOrder = -1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const arcHeader = line.match(/^#{1,3}\s*(?:Arco:\s*)?(.+)$/i)
      || line.match(/^={2,}\s*(.+?)\s*={2,}$/);
    if (arcHeader) {
      currentArc = arcHeader[1].trim().slice(0, 120) || null;
      arcOrder++;
      continue;
    }

    let body = line.replace(/^[-•*]\s+/, '').trim();
    let note = null;
    const pipeIdx = body.indexOf('|');
    if (pipeIdx !== -1) {
      note = body.slice(pipeIdx + 1).trim().slice(0, 240) || null;
      body = body.slice(0, pipeIdx).trim();
    }

    let optional = false;
    if (/\[\s*opcional\s*\]/i.test(body)) {
      optional = true;
      body = body.replace(/\[\s*opcional\s*\]/gi, '').trim();
    }
    if (/\*+$/.test(body)) {
      optional = true;
      body = body.replace(/\*+$/, '').trim();
    }
    if (!body) continue;

    const remaining = MAX_IMPORT_ITEMS - items.length;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    // Formato: "Series Name (2012) #1-3, 5" ou "Series Name #1-6" ou "Graphic Novel (1989)"
    const m = body.match(/^(.+?)(?:\s*\((\d{4})\))?\s+#([\d.,\s\-–A-Za-z]+)$/);
    if (m) {
      const series = m[1].trim().slice(0, 160);
      const year = m[2] ? Number(m[2]) : null;
      const spec = m[3].trim();
      const expanded = expandRange(series, year, spec, {
        arc: currentArc,
        arcOrder: Math.max(0, arcOrder),
        optional,
        note,
      }, remaining);
      items.push(...expanded.items);
      if (expanded.truncated) {
        truncated = true;
        break;
      }
      continue;
    }

    const noIssue = body.match(/^(.+?)(?:\s*\((\d{4})\))$/);
    const series = (noIssue ? noIssue[1] : body).trim().slice(0, 160);
    const year = noIssue ? Number(noIssue[2]) : null;
    if (series) {
      items.push({
        arc: currentArc,
        arc_order: Math.max(0, arcOrder),
        series_name: series,
        series_year: year,
        issue_number: '1',
        title: null,
        collected_in: null,
        optional,
        note,
      });
    }
  }
  return { items, truncated };
}

function safeCodePoint(cp, raw) {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)
    ? String.fromCodePoint(cp)
    : raw;
}

export function decodeXmlEntities(s) {
  return String(s || '').replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (raw, ent) => {
    const low = ent.toLowerCase();
    if (low === 'amp') return '&';
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low.startsWith('#x')) return safeCodePoint(parseInt(low.slice(2), 16), raw);
    if (low.startsWith('#')) return safeCodePoint(Number(low.slice(1)), raw);
    return raw;
  });
}

function parseXmlAttrs(tag) {
  const attrs = {};
  let i = 0;
  const len = tag.length;
  while (i < len) {
    while (i < len && /\s/.test(tag[i])) i++;
    const nameStart = i;
    while (i < len && /[A-Za-z0-9_:.-]/.test(tag[i])) i++;
    if (i === nameStart) { i++; continue; }
    const name = tag.slice(nameStart, i);
    while (i < len && /\s/.test(tag[i])) i++;
    if (tag[i] !== '=') continue;
    i++;
    while (i < len && /\s/.test(tag[i])) i++;
    const quote = tag[i];
    if (quote !== '"' && quote !== "'") continue;
    i++;
    const valStart = i;
    const valEnd = tag.indexOf(quote, valStart);
    if (valEnd === -1) break;
    attrs[name] = decodeXmlEntities(tag.slice(valStart, valEnd));
    i = valEnd + 1;
  }
  return attrs;
}

function findTagClose(src, start) {
  let quote = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '<') {
      return { close: -1, nextPos: i };
    } else if (ch === '>') {
      return { close: i, nextPos: i + 1 };
    }
  }
  return { close: -1, nextPos: src.length };
}

function extractXmlTagText(src, lower, tagName) {
  const needle = `<${tagName}`;
  const closeNeedle = `</${tagName}>`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return null;
    const after = lower[idx + needle.length];
    if (after && !/[\s>]/.test(after)) { pos = idx + needle.length; continue; }
    const { close: gt, nextPos } = findTagClose(src, idx + needle.length);
    if (gt === -1) { pos = nextPos; continue; }
    const closeIdx = lower.indexOf(closeNeedle, gt + 1);
    if (closeIdx === -1) return null;
    return src.slice(gt + 1, closeIdx);
  }
  return null;
}

// Parser linear de arquivos .cbl (ComicBookLover Reading List XML), padrão da comunidade de HQs.
export function parseCblReadingList(xml) {
  const src = String(xml || '');
  const lower = src.toLowerCase();
  const rawName = extractXmlTagText(src, lower, 'name');
  const title = rawName ? decodeXmlEntities(rawName).trim().slice(0, 140) : null;
  const maxYear = new Date().getFullYear() + 1;
  const items = [];
  let truncated = false;

  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf('<book', pos);
    if (idx === -1) break;
    const after = lower[idx + 5];
    if (after && !/[\s/>]/.test(after)) { pos = idx + 5; continue; }
    const { close: gt, nextPos } = findTagClose(src, idx + 5);
    pos = nextPos;
    if (gt === -1) continue;

    const rawAttrs = src.slice(idx + 5, src[gt - 1] === '/' ? gt - 1 : gt);
    const attrs = parseXmlAttrs(rawAttrs);
    const series = (attrs.Series || attrs.series || '').trim().slice(0, 160);
    if (!series) continue;
    if (items.length >= MAX_IMPORT_ITEMS) {
      truncated = true;
      break;
    }
    const rawNumber = (attrs.Number || attrs.number || '1').trim().replace(/^#/, '').slice(0, 24) || '1';
    const rawYear = Number(attrs.Volume || attrs.Year || attrs.year || 0);
    const seriesYear = Number.isInteger(rawYear) && rawYear >= 1930 && rawYear <= maxYear ? rawYear : null;
    items.push({
      arc: null,
      arc_order: 0,
      series_name: series,
      series_year: seriesYear,
      issue_number: rawNumber,
      title: null,
      collected_in: null,
      optional: false,
      note: null,
    });
  }
  return { title, items, truncated };
}
