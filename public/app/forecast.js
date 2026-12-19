// Cálculo puro de previsão de leitura para a fila de Quero ler e coleções.
const MONTHS_SHORT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

const fmtNum = (n) => Number(n || 0).toLocaleString('pt-BR');
const pluralize = (n, one, many) => `${fmtNum(n)} ${n === 1 ? one : many}`;

export function computeForecast(books, { minutesPerPage = 2, dailyMinutes = 30, today = new Date() } = {}) {
  const list = Array.isArray(books) ? books : [];
  const rawMpp = Number(minutesPerPage);
  const mpp = Number.isFinite(rawMpp) && rawMpp > 0 ? rawMpp : 2;
  const rawDaily = Number(dailyMinutes);
  const daily = Number.isFinite(rawDaily) && rawDaily > 0 ? rawDaily : 30;
  const refDate = today instanceof Date && !Number.isNaN(today.getTime()) ? today : new Date();

  const counted = [];
  const missingBooks = [];
  let totalPages = 0;

  for (const book of list) {
    const pages = Number(book?.pages);
    if (Number.isFinite(pages) && pages > 0) {
      counted.push(book);
      totalPages += Math.round(pages);
    } else {
      missingBooks.push(book);
    }
  }

  const totalMinutes = Math.round(totalPages * mpp);
  const daysNeeded = totalMinutes > 0 ? Math.ceil(totalMinutes / daily) : 0;

  let finishDate = null;
  if (daysNeeded > 0) {
    const base = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
    base.setDate(base.getDate() + daysNeeded);
    const pad = (v) => String(v).padStart(2, '0');
    finishDate = {
      year: base.getFullYear(),
      monthIndex: base.getMonth(),
      day: base.getDate(),
      iso: `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}`,
    };
  }

  return {
    totalBooks: list.length,
    countedBooks: counted.length,
    missingBooks,
    totalPages,
    totalMinutes,
    daysNeeded,
    finishDate,
    minutesPerPage: mpp,
    dailyMinutes: daily,
  };
}

export function formatReadingTime(totalMinutes) {
  const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
  if (mins === 0) return '0 min';
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours >= 100 || rem === 0) return `${fmtNum(hours)} h`;
  return `${fmtNum(hours)} h ${rem} min`;
}

export function formatCalendarSpan(days) {
  const d = Math.max(0, Math.round(Number(days) || 0));
  if (d === 0) return null;
  if (d < 45) return pluralize(d, 'dia', 'dias');
  if (d < 365) {
    const months = Math.max(1, Math.round(d / 30.4375));
    if (months >= 12) return pluralize(1, 'ano', 'anos');
    return pluralize(months, 'mês', 'meses');
  }
  const years = Math.floor(d / 365.25);
  const remMonths = Math.round((d - years * 365.25) / 30.4375);
  if (remMonths >= 12) return pluralize(years + 1, 'ano', 'anos');
  if (remMonths <= 0) return pluralize(years, 'ano', 'anos');
  return `${pluralize(years, 'ano', 'anos')} e ${pluralize(remMonths, 'mês', 'meses')}`;
}

export function formatFinishDate(finishDate, daysNeeded) {
  if (!finishDate || !daysNeeded) return null;
  if (daysNeeded <= 90) {
    return `${finishDate.day} de ${MONTHS_SHORT[finishDate.monthIndex]}. de ${finishDate.year}`;
  }
  return `${MONTHS_SHORT[finishDate.monthIndex]}. de ${finishDate.year}`;
}

export function formatDailyPace(dailyMinutes) {
  const mins = Math.max(1, Math.round(Number(dailyMinutes) || 30));
  if (mins < 60) return `${mins} min/dia`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${h} h ${rem} min/dia` : `${h} h/dia`;
}

export function formatMinutesPerPage(mpp) {
  const n = Number(mpp) || 2;
  const text = Number.isInteger(n) ? String(n) : n.toFixed(1).replace('.', ',');
  return `${text} min/pág.`;
}
