// LoanMitra - Dialogflow ES fulfillment webhook (v4: + RBI rates)
// Answers from loan_data.json with cards + quick-reply buttons for Dialogflow Messenger.
// Works on Vercel (api/webhook.js) or Google Cloud Functions (entry point: dialogflowWebhook).

const DATA = require('./loan_data.json');
const BANKS = DATA.meta.banks; // { sbi: 'SBI', hdfc: 'HDFC Bank', icici: 'ICICI Bank' }
const LOAN_TYPES = DATA.meta.loan_types; // ['home', 'personal', 'car', 'education']
const DISCLAIMER = DATA.meta.disclaimer;
const LAST_CHECKED = DATA.meta.last_checked;
const LOAN_CTX = 'loan-ctx';
const EMI_CTX = 'emi-pending';
const SWITCHABLE = ['InterestRate', 'CompareRates', 'Documents', 'ProcessingFee', 'Prepayment', 'LatePayment', 'Tenure', 'Moratorium', 'LoanSummary', 'CreditScore'];

// ======================= small helpers =======================
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const rupees = (n) => 'Rs ' + Math.round(n).toLocaleString('en-IN');
const first = (v) => (Array.isArray(v) ? v[0] : v);
const isBlank = (v) => { v = first(v); return v === null || v === undefined || (typeof v === 'string' && v.trim() === ''); };
// Dialogflow returns stored values as strings, "" or null - always convert carefully.
const toNum = (v) => { v = first(v); if (isBlank(v)) return null; const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
const NS = 'Not published on the bank website - please confirm with the bank';
const show = (v) => (isBlank(v) || String(v).startsWith('Not stated') ? NS : String(v));
const loan = (lt, b) => DATA.loans[lt][b];
const fmtRate = (r) => (Number.isInteger(r) ? String(r) : String(+r.toFixed(2)));

// ---- number words ("five lakh", "twenty five years") -> digits
const UNITS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
function wordsToDigits(s) {
  s = s.replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b/g, (m, t, u) => String(TENS[t] + UNITS[u]));
  s = s.replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/g, (m) => String(TENS[m]));
  s = s.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b/g, (m) => String(UNITS[m]));
  s = s.replace(/\b(\d+)\s+hundred\b/g, (m, n) => String(n * 100)).replace(/\bhundred\b/g, '100');
  s = s.replace(/\bhalf\b/g, '0.5');
  return s;
}

// Loan types / banks we do NOT cover
const UNSUPPORTED = /\b(business|msme|sme|gold|two[\s-]?wheeler|2[\s-]?wheeler|bike|scooter|scooty|motorcycle|loan against property|\blap\b|agri(culture|cultural)?|tractor|crop|kisan|credit card|overdraft|loan against (fd|fixed deposit|shares|securities|mutual funds?|insurance|gold)|payday|micro ?finance|start[\s-]?up|working capital|commercial vehicle|truck|mudra|consumer durable|mobile loan)\b/i;
const OTHER_BANKS = /\b(axis|kotak|pnb|punjab national|bank of baroda|\bbob\b|canara|union bank|yes bank|idfc|indusind|idbi|bajaj|bank of india|indian bank|federal bank|au small|rbl|lic housing|tata capital|citi|hsbc|standard chartered|sbm|dcb)\b/i;

function normLoanType(v) {
  v = first(v);
  if (isBlank(v)) return null;
  const s = String(v).toLowerCase().replace(UNSUPPORTED, ' ');
  if (/\b(home|house|housing|flat|apartment|ghar)\b/.test(s)) return 'home';
  if (/\bpersonal\b/.test(s)) return 'personal';
  if (/\b(car|auto|vehicle|four[\s-]?wheeler|4[\s-]?wheeler|suv)\b/.test(s)) return 'car';
  if (/\b(education|edu|student|study|studies|college|university|abroad|tuition|mba|course)\b/.test(s)) return 'education';
  return null;
}
function normBank(v) {
  v = first(v);
  if (isBlank(v)) return null;
  const s = String(v).toLowerCase();
  if (/\b(sbi|state bank)\b/.test(s)) return 'sbi';
  if (/\bhdfc\b/.test(s)) return 'hdfc';
  if (/\bicici\b/.test(s)) return 'icici';
  return null;
}
function normEmployment(v) {
  v = first(v);
  if (isBlank(v)) return null;
  const s = String(v).toLowerCase();
  if (/student|studying|college|school/.test(s)) return 'student';
  if (/self|business|professional|freelanc|own|shop|trader|doctor|lawyer|\bca\b|consultant|farmer|agricultur/.test(s)) return 'self_employed';
  if (/salar|job|employ|service|working|govt|government|psu|private|company|engineer|teacher/.test(s)) return 'salaried';
  return null;
}

// ---- money: 500000, "5,00,000", "16,543", "5 lakh", "5L", "1.2 crore", "50k", "6 LPA" (yearly), "none" = 0
function parseMoney(v, opts = {}) {
  v = first(v);
  if (isBlank(v)) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'object' && v.amount !== undefined) return toNum(v.amount);
  let s = wordsToDigits(String(v).toLowerCase()).replace(/,/g, '').replace(/₹|\brs\.?|\binr\b|\brupees?\b/g, ' ').trim();
  if (!/\d/.test(s) && /\b(no|none|nil|zero|nothing|na|n\/a|nope|not|dont|don't|do not)\b/.test(s)) return 0;
  const m = s.match(/(\d+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|lac|lpa|l|k|thousand|million|mn)?\b/);
  if (!m) return null;
  let n = parseFloat(m[1]);
  const u = m[2] || '';
  if (u.startsWith('cr')) n *= 1e7;
  else if (u.startsWith('la') || u === 'l' || u === 'lpa') n *= 1e5;
  else if (u === 'k' || u === 'thousand') n *= 1e3;
  else if (u === 'million' || u === 'mn') n *= 1e6;
  if (opts.monthly && (u === 'lpa' || /\b(per annum|p\.?a\.?|pa|yearly|annual(ly)?|per year|a year|ctc)\b/.test(s))) n = n / 12;
  return n;
}

// ---- EMI text parser: finds amount, tenure (months) and rate (%) in ANY order and wording.
// `expect` = which value a lone number should be used for ('amount' | 'tenure' | 'rate').
function parseEmiText(text, expect) {
  const out = { notes: [] };
  let s = wordsToDigits(String(text || '').toLowerCase())
    .replace(/(\d),(?=\d)/g, '$1')
    .replace(/₹|\brs\.?|\binr\b|\brupees?\b/g, ' ')
    .replace(/\bper\s*cent\b|\bpercent(age)?\b|\bpc\b/g, '%')
    .replace(/\bp\.?\s?a\.?(?=\s|$)/g, '%');
  const re = /(\d+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|lac|lpa|l|k|thousand|million|mn|years?|yrs?|yr|y|months?|mons?|mos?|mo|m|%)?(?![a-z])/g;
  const tokens = [];
  let m;
  while ((m = re.exec(s))) {
    const before = s.slice(Math.max(0, m.index - 18), m.index);
    tokens.push({ n: parseFloat(m[1]), u: m[2] || '', before, hasDot: m[1].includes('.') });
  }
  let amount = 0, gotAmount = false, months = 0, gotMonths = false;
  const bare = [];
  for (const t of tokens) {
    const u = t.u;
    if (/^(crores?|cr)$/.test(u)) { amount += t.n * 1e7; gotAmount = true; }
    else if (/^(lakhs?|lacs?|lac|lpa|l)$/.test(u)) { amount += t.n * 1e5; gotAmount = true; }
    else if (/^(k|thousand)$/.test(u)) { amount += t.n * 1e3; gotAmount = true; }
    else if (/^(million|mn)$/.test(u)) { amount += t.n * 1e6; gotAmount = true; }
    else if (/^(years?|yrs?|yr|y)$/.test(u)) { months += t.n * 12; gotMonths = true; }
    else if (/^(months?|mons?|mos?|mo|m)$/.test(u)) { months += t.n; gotMonths = true; }
    else if (u === '%') { out.rate = t.n; }
    else if (/(rate|interest|roi|@|\bat)\s*(of|is|=|:)?\s*$/.test(t.before)) out.rate = t.n;
    else if (/(tenure|period|duration|term|time|\bin)\s*(of|is|=|:)?\s*$/.test(t.before)) { months += t.n <= 40 ? t.n * 12 : t.n; gotMonths = true; if (t.n <= 40) out.notes.push(`${t.n} as years`); }
    else if (/(amount|loan|principal|borrow\w*|need|want|take|of)\s*(of|is|=|:)?\s*$/.test(t.before) && t.n >= 1000) { amount += t.n; gotAmount = true; }
    else if (/\bfor\s*$/.test(t.before) && t.n < 1000 && !gotMonths) { months += t.n <= 40 ? t.n * 12 : t.n; gotMonths = true; }
    else bare.push(t);
  }
  // Any number of 1000 or more is the loan amount
  for (let i = bare.length - 1; i >= 0; i--) {
    if (bare[i].n >= 1000 && !gotAmount) { amount = bare[i].n; gotAmount = true; bare.splice(i, 1); }
  }
  // A single number answering our last question
  if (bare.length === 1 && expect) {
    const n = bare[0].n;
    if (expect === 'amount' && !gotAmount && n > 0) {
      if (n < 1000) { amount = n * 1e5; out.notes.push(`${fmtRate(n)} as ${rupees(n * 1e5)}`); } else amount = n;
      gotAmount = true; bare.length = 0;
    } else if (expect === 'tenure' && !gotMonths && n > 0) {
      months = n <= 40 ? n * 12 : n; gotMonths = true; bare.length = 0;
      out.notes.push(n <= 40 ? `${fmtRate(n)} as years` : `${fmtRate(n)} as months`);
    } else if (expect === 'rate' && out.rate === undefined && n > 0) {
      out.rate = n < 1 ? n * 100 : n; bare.length = 0;
    }
  }
  // Two small numbers left (e.g. "10 lakh 9 5"): work out which is rate and which is years
  const needRate = out.rate === undefined;
  if (bare.length && (gotAmount || expect)) {
    if (bare.length === 1) {
      const n = bare[0].n;
      if (needRate && !gotMonths) { /* ambiguous single number: leave it, we will ask */ out.ambiguous = n; }
      else if (needRate) out.rate = n;
      else if (!gotMonths) { months = n <= 40 ? n * 12 : n; gotMonths = true; }
    } else if (bare.length >= 2 && needRate && !gotMonths) {
      let [a, b] = bare;
      let rateTok, tenTok;
      if (a.hasDot !== b.hasDot) { rateTok = a.hasDot ? a : b; tenTok = a.hasDot ? b : a; }
      else if (a.n > 30 || b.n > 30) { tenTok = a.n > 30 ? a : b; rateTok = tenTok === a ? b : a; }
      else if (a.n < 6 || b.n < 6) { tenTok = a.n < 6 ? a : b; rateTok = tenTok === a ? b : a; }
      else { rateTok = a; tenTok = b; }
      out.rate = rateTok.n;
      months = tenTok.n <= 40 ? tenTok.n * 12 : tenTok.n;
      gotMonths = true;
      out.notes.push(`${fmtRate(rateTok.n)}% as the interest rate and ${fmtRate(tenTok.n)} ${tenTok.n <= 40 ? 'years' : 'months'} as the tenure`);
    }
  }
  if (gotAmount) out.amount = amount;
  if (gotMonths) out.months = Math.round(months);
  if (out.rate !== undefined && out.rate < 1 && out.rate > 0) out.rate *= 100;
  return out;
}

function emi(p, ratePct, months) {
  const r = ratePct / 12 / 100;
  if (r === 0) return p / months;
  const f = Math.pow(1 + r, months);
  return (p * r * f) / (f - 1);
}
function loanFromEmi(e, ratePct, months) {
  const r = ratePct / 12 / 100;
  if (r === 0) return e * months;
  return (e * (1 - Math.pow(1 + r, -months))) / r;
}
const years = (mo) => (mo % 12 === 0 ? `${mo / 12} year${mo === 12 ? '' : 's'}` : `${mo} months (${(mo / 12).toFixed(1)} years)`);

function findContext(body, name) {
  const list = (body.queryResult && body.queryResult.outputContexts) || [];
  return list.find((c) => c.name && c.name.endsWith('/contexts/' + name));
}

function getParams(body) {
  const qr = body.queryResult || {};
  const p = qr.parameters || {};
  const text = qr.queryText || '';
  const ctx = findContext(body, LOAN_CTX);
  const mem = (ctx && ctx.parameters) || {};
  const intent = (qr.intent && qr.intent.displayName) || '';
  const ltSaid = normLoanType(p.loan_type) || normLoanType(text);
  const bankSaid = normBank(p.bank) || normBank(text);
  const noBankMemory = ['Eligibility', 'CompareRates', 'CreditScore', 'EMICalculator', 'RBIRates'].includes(intent);
  return {
    intent, text, ltSaid, bankSaid,
    memLoanType: normLoanType(mem.loan_type), memBank: normBank(mem.bank), lastIntent: isBlank(mem.last_intent) ? null : String(first(mem.last_intent)),
    loanType: ltSaid || normLoanType(mem.loan_type),
    bank: bankSaid || (ltSaid || noBankMemory ? null : normBank(mem.bank)),
    employment: normEmployment(p.employment_type),
    age: toNum(p.age),
    incomeRaw: first(p.income),
    emiRaw: first(p.existing_emi),
    creditScore: toNum(p.credit_score),
    amount: parseMoney(p.amount), rate: toNum(p.rate), tenure: first(p.tenure),
  };
}

// ======================= reply builders =======================
const MENU = ['Interest rates', 'Check my eligibility', 'Calculate EMI', 'Documents needed', 'Processing fees', 'Credit score needed', 'Everything about a loan', 'RBI repo rate'];
const RBI = DATA.rbi || {};

function nextChips(lt, bank) {
  if (!lt) return MENU.slice(0, 5);
  const chips = [];
  if (bank) chips.push(`Everything about ${BANKS[bank]} ${lt} loan`);
  else chips.push(`Compare ${lt} loan rates`);
  chips.push(`Am I eligible for a ${lt} loan`, `Documents for ${lt} loan`, `Calculate ${lt} loan EMI`, 'Menu');
  return chips;
}
const typeChips = (pattern) => LOAN_TYPES.map((lt) => pattern.replace('{lt}', lt).replace('{LT}', title(lt)));
const bankChips = (pattern, lt) => Object.keys(BANKS).map((b) => pattern.replace('{bank}', BANKS[b]).replace('{lt}', lt));

// cards: [{heading, lines}], chips: ['text' | {text, link}]
function reply({ heading, lines = [], cards, chips = [] }) {
  const list = cards || [{ heading, lines }];
  const plain = list.map((c) => [c.heading, ...(c.lines || [])].filter(Boolean).join('\n')).join('\n\n');
  const richContent = list.map((c) => [{ type: 'description', title: c.heading || '', text: (c.lines || []).map(String) }]);
  const opts = chips.filter(Boolean).slice(0, 8).map((c) => (typeof c === 'string' ? { text: c } : { text: c.text, link: c.link }));
  if (opts.length) richContent.push([{ type: 'chips', options: opts }]);
  return { plain, messages: [{ payload: { richContent } }] };
}
const sourceChip = (lt, b) => { const u = (loan(lt, b).source || [])[0]; return u ? { text: `🔗 ${BANKS[b]} official page`, link: u } : null; };

const UNSUPPORTED_REPLY = (what) => reply({
  heading: 'Not covered yet',
  lines: [`Sorry, I don't have information on ${what ? what + ' loans' : 'that loan'}.`, 'I cover Home, Personal, Car and Education loans from SBI, HDFC Bank and ICICI Bank.'],
  chips: typeChips('Everything about {lt} loan'),
});

// ======================= intent handlers =======================
const handlers = {
  'Default Welcome Intent': () => reply({
    heading: 'Hello! I am LoanMitra, your loan assistant 👋',
    lines: ['I can explain interest rates, eligibility, documents, charges, repayment and EMI for Home, Personal, Car and Education loans from SBI, HDFC Bank and ICICI Bank.', 'Tap a button below or type your question in your own words.'],
    chips: MENU,
  }),

  Help: () => reply({
    heading: 'Here is what I can help with',
    lines: ['• Interest rates, and comparing banks', '• Eligibility check (age, income, EMIs, credit score)', '• Documents checklist', '• Processing fee, prepayment, foreclosure and late-payment charges', '• Tenure, moratorium and repayment', '• EMI calculator - e.g. "EMI for 16,543 for 2 years at 11%"', '• Full details, e.g. "Everything about SBI home loan"', '• Loan basics: credit score, FOIR, collateral, tax benefits and more', '• RBI rates: repo, SDF, MSF, Bank Rate, CRR, SLR and what they mean for your EMI'],
    chips: MENU,
  }),

  AboutBot: () => reply({
    heading: 'About me',
    lines: ['I am LoanMitra, a chatbot (not a human) that explains Home, Personal, Car and Education loans from SBI, HDFC Bank and ICICI Bank.', `My bank data comes from the banks' official websites, last checked on ${LAST_CHECKED}. I give general information only and cannot approve loans.`],
    chips: MENU,
  }),

  UnsupportedLoan: (p) => {
    const m = p.text.match(UNSUPPORTED);
    return UNSUPPORTED_REPLY(m ? m[0].toLowerCase() : null);
  },

  LoanTypes: () => reply({
    heading: 'Loans I can help with',
    lines: ['🏠 Home Loan - buy, build or renovate a home', '👤 Personal Loan - for any personal need', '🚗 Car Loan - new car', '🎓 Education Loan - studies in India or abroad', 'Banks: SBI, HDFC Bank and ICICI Bank.'],
    chips: typeChips('Everything about {lt} loan'),
  }),

  InterestRate: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Which loan?', lines: ['Choose a loan to see interest rates:'], chips: typeChips('{LT} loan interest rate') });
    const lines = (bank ? [bank] : Object.keys(BANKS)).map((b) => { const r = loan(loanType, b).rates; return `${BANKS[b]}: ${r.interest_rate} (${r.rate_type}) [${r.rate_as_on}]`; });
    if (loanType === 'home' && RBI.repo) lines.push(`Note: RBI raised the repo rate to ${RBI.repo.value.toFixed(2)}% on 4 Dec 2026, so repo-linked home loan rates are rising.`);
    lines.push('Your actual rate depends on your credit score, income and profile.');
    return reply({ heading: `${title(loanType)} loan interest rates`, lines, chips: [...nextChips(loanType, bank), bank ? sourceChip(loanType, bank) : null] });
  },

  CompareRates: ({ loanType }) => {
    if (!loanType) return reply({ heading: 'Compare which loan?', lines: ['Choose a loan type:'], chips: typeChips('Compare {lt} loan rates') });
    const list = Object.keys(BANKS).map((b) => ({ b, r: loan(loanType, b).rates })).sort((x, y) => (x.r.min_rate ?? 99) - (y.r.min_rate ?? 99));
    const lines = list.map((x) => `${BANKS[x.b]}: from ${typeof x.r.min_rate === 'number' ? x.r.min_rate.toFixed(2) + '%' : 'n/a'}${typeof x.r.max_rate === 'number' ? ' up to ' + x.r.max_rate.toFixed(2) + '%' : ''}`);
    lines.push('The lowest starting rate is not always the cheapest overall - also compare processing fee and prepayment charges.');
    return reply({ heading: `${title(loanType)} loan rates (lowest first)`, lines, chips: [...bankChips('Everything about {bank} {lt} loan', loanType), `${title(loanType)} loan processing fee`, `Calculate ${loanType} loan EMI`] });
  },

  Documents: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Documents for which loan?', lines: ['Choose a loan:'], chips: typeChips('Documents for {lt} loan') });
    if (!bank) return reply({ heading: `Documents for ${loanType} loan`, lines: ['Which bank?'], chips: bankChips('Documents for {bank} {lt} loan', loanType) });
    const lines = (loan(loanType, bank).documents || []).map((d) => `• ${d.applicant_type}: ${d.list}`);
    return reply({ heading: `Documents: ${BANKS[bank]} ${title(loanType)} Loan`, lines, chips: [...nextChips(loanType, bank), sourceChip(loanType, bank)] });
  },

  ProcessingFee: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Processing fee for which loan?', lines: ['Choose a loan:'], chips: typeChips('{LT} loan processing fee') });
    const lines = (bank ? [bank] : Object.keys(BANKS)).map((b) => `${BANKS[b]}: ${show(loan(loanType, b).charges.processing_fee)}`);
    lines.push('GST (18%) is usually charged extra on fees.');
    return reply({ heading: `${title(loanType)} loan processing fee`, lines, chips: [`${title(loanType)} loan prepayment charges`, ...nextChips(loanType, bank).slice(0, 4)] });
  },

  Prepayment: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Prepayment for which loan?', lines: ['Choose a loan:'], chips: typeChips('{LT} loan prepayment charges') });
    const lines = [];
    for (const b of bank ? [bank] : Object.keys(BANKS)) { const c = loan(loanType, b).charges; lines.push(`${BANKS[b]} - part-payment: ${show(c.part_prepayment)}`, `${BANKS[b]} - full closure: ${show(c.foreclosure)}`); }
    return reply({ heading: `${title(loanType)} loan prepayment and foreclosure`, lines, chips: [`${title(loanType)} loan late payment charges`, ...nextChips(loanType, bank).slice(0, 4)] });
  },

  LatePayment: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Late payment for which loan?', lines: ['Choose a loan:'], chips: typeChips('{LT} loan late payment charges') });
    const lines = [];
    for (const b of bank ? [bank] : Object.keys(BANKS)) { const c = loan(loanType, b).charges; lines.push(`${BANKS[b]} - late payment: ${show(c.late_payment)}`, `${BANKS[b]} - EMI bounce: ${show(c.emi_bounce)}`); }
    lines.push('Missing EMIs also lowers your credit score.');
    return reply({ heading: `${title(loanType)} loan late payment charges`, lines, chips: ['How can I improve my credit score', ...nextChips(loanType, bank).slice(0, 4)] });
  },

  Tenure: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Tenure for which loan?', lines: ['Choose a loan:'], chips: typeChips('Maximum tenure for {lt} loan') });
    const lines = (bank ? [bank] : Object.keys(BANKS)).map((b) => `${BANKS[b]}: ${show(loan(loanType, b).repayment.max_tenure)}`);
    return reply({ heading: `${title(loanType)} loan maximum tenure`, lines, chips: nextChips(loanType, bank) });
  },

  Moratorium: ({ loanType, bank }) => {
    const lt = loanType || 'education';
    const lines = (bank ? [bank] : Object.keys(BANKS)).map((b) => `${BANKS[b]}: ${show(loan(lt, b).repayment.moratorium)}`);
    return reply({ heading: `${title(lt)} loan moratorium (repayment holiday)`, lines, chips: nextChips(lt, bank) });
  },

  LoanSummary: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Which loan?', lines: ['Choose a loan to see full details:'], chips: typeChips('Everything about {lt} loan') });
    if (!bank) {
      const lines = Object.keys(BANKS).map((b) => `${BANKS[b]}: ${loan(loanType, b).rates.interest_rate}`);
      return reply({ heading: `${title(loanType)} loan - pick a bank for full details`, lines: ['Starting rates:', ...lines], chips: [...bankChips('Everything about {bank} {lt} loan', loanType), `Am I eligible for a ${loanType} loan`, `Calculate ${loanType} loan EMI`] });
    }
    const L = loan(loanType, bank), r = L.rates, e = L.eligibility, c = L.charges, p = L.repayment;
    const cards = [
      { heading: `${BANKS[bank]} ${title(loanType)} Loan`, lines: [`Scheme: ${show(r.scheme)}`, `Interest rate: ${show(r.interest_rate)}`, `Rate type: ${show(r.rate_type)} [${show(r.rate_as_on)}]`, `Loan amount: ${show(r.loan_amount)}`, `Maximum tenure: ${show(p.max_tenure)}`] },
      { heading: '✅ Eligibility', lines: [`Who can apply: ${show(e.who_can_apply)}`, `Age: ${show(e.min_age)} to ${show(e.max_age)}`, `Minimum income: ${show(e.min_income)}`, `Work experience: ${show(e.work_experience)}`, `Credit score: ${show(e.credit_score)}`] },
      { heading: '📄 Documents', lines: (L.documents || []).map((d) => `• ${d.applicant_type}: ${d.list}`) },
      { heading: '🧾 Charges', lines: [`Processing fee: ${show(c.processing_fee)}`, `Part-prepayment: ${show(c.part_prepayment)}`, `Full closure: ${show(c.foreclosure)}`, `Late payment: ${show(c.late_payment)}`, `EMI bounce: ${show(c.emi_bounce)}`] },
      { heading: '🔁 Repayment', lines: [`How you repay: ${show(p.how_you_repay)}`, ...(isBlank(p.moratorium) || p.moratorium === '-' ? [] : [`Moratorium: ${show(p.moratorium)}`]), ...(isBlank(p.notes) || p.notes === '-' ? [] : [`Note: ${p.notes}`]), ...(r.notes && r.notes !== '-' ? [`Note: ${r.notes}`] : []), `Data checked on ${LAST_CHECKED}. ${DISCLAIMER}`] },
    ];
    return reply({ cards, chips: [`Am I eligible for a ${loanType} loan`, `Calculate ${loanType} loan EMI`, `Compare ${loanType} loan rates`, sourceChip(loanType, bank), 'Menu'] });
  },

  CreditScore: ({ loanType, bank, creditScore, text }) => {
    let score = creditScore;
    if (!score) { const m = String(text).match(/\b(\d{3})\b/); if (m) score = +m[1]; }
    const lines = [];
    if (score && (score < 300 || score > 900)) lines.push(`${score} is not a valid credit score. CIBIL scores range from 300 to 900.`);
    else if (score) {
      let v;
      if (score >= 750) v = 'Excellent - you should get good offers and lower rates.';
      else if (score >= 700) v = 'Good - most banks accept this.';
      else if (score >= 650) v = 'Fair - approval is possible, but the rate may be higher.';
      else if (score >= 550) v = 'Low - approval may be difficult. Improve your score or add a co-applicant with a good score.';
      else v = 'Very low - most banks will reject the loan now. Work on improving your score first.';
      lines.push(`Your score ${score}: ${v}`);
    } else if (/\b(calculate|check|know|find|tell|what('?s| is)|show|get)\b.*\bmy\b.*(score|cibil)|\bmy (credit )?(score|cibil)\b/i.test(text)) {
      return reply({ heading: 'Checking your credit score', lines: ['I cannot see or calculate your personal credit score - only credit bureaus can.', 'Check it free on the CIBIL, Experian, Equifax or CRIF High Mark websites, or in many bank apps. Checking your own score does not lower it.', 'Once you know it, tell me, e.g. "my credit score is 720", and I will tell you what it means for a loan.'], chips: ['What is a good CIBIL score', 'How can I improve my credit score', 'Credit score needed', 'Menu'] });
    }
    const types = loanType ? [loanType] : LOAN_TYPES.filter((t) => t !== 'education');
    const req = [];
    for (const lt of types) for (const b of bank ? [bank] : Object.keys(BANKS)) {
      const rules = loan(lt, b).rules || {};
      const mins = ['salaried', 'self_employed'].filter((k) => rules[k] && typeof rules[k] === 'object' && rules[k].min_credit_score).map((k) => `${rules[k].min_credit_score}+ (${k.replace('_', '-')})`);
      if (mins.length) req.push(`${BANKS[b]} ${lt} loan: ${mins.join(', ')}`);
    }
    if (req.length) lines.push('Published minimums:', ...req);
    if (loanType === 'education') lines.push('For education loans, the co-borrower\'s (parent\'s) credit history matters most.');
    lines.push('In general, banks prefer a CIBIL score of 700-750 or more; 750+ usually gets the best rates. Other banks/loans above do not publish a fixed minimum.');
    return reply({ heading: loanType ? `Credit score for a ${loanType} loan` : 'Credit score needed for a loan', lines, chips: ['How can I improve my credit score', loanType ? `Am I eligible for a ${loanType} loan` : 'Check my eligibility', 'What is a good CIBIL score', 'Menu'] });
  },

  Eligibility: (p) => {
    const { loanType, bank } = p;
    if (!loanType) return reply({ heading: 'Eligibility for which loan?', lines: ['Choose a loan:'], chips: typeChips('Am I eligible for a {lt} loan') });
    const emp = p.employment;
    if (!emp) return reply({ heading: 'One more detail', lines: ['Please tell me if you are salaried, self-employed or a student.'], chips: [`Am I eligible for a ${loanType} loan`] });
    if (loanType !== 'education' && emp === 'student')
      return reply({ heading: 'Students and this loan', lines: [`A ${loanType} loan needs a regular income, so students usually apply with an earning parent as the main applicant.`, 'If you need money for your studies, check the Education Loan.'], chips: ['Am I eligible for an education loan', 'Everything about education loan', 'Menu'] });
    const notes = [];
    let age = p.age;
    if (age === null) { const m = String(p.text).match(/\b(\d{2})\b/); if (m) age = +m[1]; }
    if (age === null || age < 10 || age > 100) return reply({ heading: 'Age not understood', lines: ['Please start again and type your age as a number, e.g. 28.'], chips: [`Am I eligible for a ${loanType} loan`] });
    let income = parseMoney(p.incomeRaw, { monthly: true });
    if (income !== null && income > 0 && income < 10) { notes.push(`I took your income as ${rupees(income * 1e5)} per month.`); income *= 1e5; }
    else if (income !== null && income >= 10 && income < 1000) { notes.push(`I took your income as ${rupees(income * 1e3)} per month.`); income *= 1e3; }
    if (loanType !== 'education' && (income === null || income <= 0)) return reply({ heading: 'Income not understood', lines: ['Please start again and type your monthly take-home income like 35000, 35k, 1.2 lakh or 6 LPA.'], chips: [`Am I eligible for a ${loanType} loan`] });
    let existing = parseMoney(p.emiRaw);
    if (existing === null) { existing = 0; notes.push('I assumed you have no current EMIs.'); }
    let score = p.creditScore;
    if (score && (score < 300 || score > 900)) score = null;

    const lines = [...notes];
    for (const b of bank ? [bank] : Object.keys(BANKS)) {
      const L = loan(loanType, b);
      const type = loanType === 'education' ? 'student' : emp;
      const rule = L.rules[type];
      if (rule === 'not_offered') { lines.push(`❌ ${BANKS[b]}: not offered to ${type.replace('_', '-')} applicants.`); continue; }
      if (!rule) { lines.push(`❔ ${BANKS[b]}: exact rules are not published. Criteria: ${show(L.eligibility.who_can_apply)}.`); continue; }
      const problems = [];
      if (rule.min_age && age < rule.min_age) problems.push(`minimum age is ${rule.min_age}`);
      if (rule.max_age && age > rule.max_age) problems.push(`maximum age is ${rule.max_age}`);
      if (loanType !== 'education' && rule.min_monthly_income && income < rule.min_monthly_income) problems.push(`minimum income is about ${rupees(rule.min_monthly_income)}/month`);
      if (rule.min_credit_score && score && score < rule.min_credit_score) problems.push(`a credit score of ${rule.min_credit_score}+ is preferred`);
      if (loanType !== 'education' && existing / income > rule.max_emi_ratio) problems.push(`your current EMIs are over ${Math.round(rule.max_emi_ratio * 100)}% of income`);
      if (problems.length) { lines.push(`⚠️ ${BANKS[b]}: may NOT meet the criteria (${problems.join('; ')}).`); continue; }
      if (loanType === 'education') { lines.push(`✅ ${BANKS[b]}: you MAY be eligible. A parent/guardian co-borrower is needed. ${show(L.eligibility.max_emi_loan_limit)}.`); continue; }
      const room = income * rule.max_emi_ratio - existing;
      const rate = L.rates.min_rate;
      const est = { home: 240, personal: 60, car: 60 }[loanType];
      let extra = ` New EMI you could afford: up to about ${rupees(room)}/month.`;
      if (room > 0 && typeof rate === 'number') extra += ` At ${rate}% for ${est / 12} years, that is a loan of roughly ${rupees(loanFromEmi(room, rate, est))}.`;
      lines.push(`✅ ${BANKS[b]}: you MAY be eligible.${extra}`);
    }
    lines.push(DISCLAIMER);
    return reply({ heading: `${title(loanType)} loan eligibility`, lines, chips: [`Calculate ${loanType} loan EMI`, `Documents for ${loanType} loan`, `Credit score needed for ${loanType} loan`, `Compare ${loanType} loan rates`, 'Menu'] });
  },


  RBIRates: (p) => {
    const t = p.text.toLowerCase();
    const v = (k) => { const r = RBI[k]; if (!r) return 'n/a'; return typeof r.value === 'number' ? `${r.value.toFixed(2)}${String(r.unit).startsWith('%') ? r.unit : ' ' + r.unit}` : String(r.value); };
    const line = (k) => (RBI[k] ? `${RBI[k].item}: ${v(k)}` : null);
    const decided = 'Last changed on 4 Dec 2026.';
    const allRates = { heading: '🏦 RBI policy rates (current)', lines: ['repo', 'sdf', 'msf', 'bank_rate', 'reverse_repo', 'crr', 'slr'].map(line).filter(Boolean).concat([decided]) };
    const decision = { heading: '📢 Latest RBI decision', lines: [line('decision'), RBI.decision && RBI.decision.meaning, line('stance'), line('vote')].filter(Boolean) };
    const outlook = { heading: '📈 RBI outlook', lines: [line('cpi_latest'), line('cpi_fy27'), RBI.cpi_fy27 && RBI.cpi_fy27.meaning, line('gdp_fy27')].filter(Boolean) };
    const chips = ['How does the repo rate affect my EMI', 'Home loan interest rate', 'Compare home loan rates', 'What is CRR', 'Menu'];
    const src = RBI.repo ? { text: '🔗 RBI official page', link: RBI.repo.source } : null;

    // Effect on loans / EMI
    if (/affect|impact|effect|emi|hike|increase|cut|my loan|borrower|change.*(loan|emi)|why.*(rate|emi)/.test(t) && !/^\s*what is (crr|slr|msf|sdf)/.test(t)) {
      const P = 3000000, n = 240, base = 8.5;
      const e0 = emi(P, base, n), e1 = emi(P, base + 0.5, n);
      return reply({
        cards: [
          { heading: 'How the repo rate affects your loan', lines: [
            `RBI raised the repo rate by 0.50% to ${v('repo')} on 4 Dec 2026.`,
            'Floating-rate loans linked to the repo rate (most home loans, and some education loans) go up by about the same amount at their next reset. Banks must reset external-benchmark loans at least once every 3 months.',
            'Fixed-rate loans (most personal and car loans) do not change for existing borrowers, but new loans may become costlier.',
            'When your rate rises, the bank usually increases your tenure first. You can ask to raise the EMI instead, or prepay part of the loan - floating-rate home loans have no prepayment penalty.',
          ] },
          { heading: 'Example', lines: [
            `Rs 30 lakh home loan for 20 years at ${base}%: EMI ${rupees(e0)}.`,
            `At ${base + 0.5}% (after a 0.50% hike): EMI ${rupees(e1)} - about ${rupees(e1 - e0)} more per month, or ${rupees((e1 - e0) * n)} over 20 years.`,
          ] },
          { heading: 'Bank updates after the hike', lines: [
            `HDFC Bank home loan: ${loan('home', 'hdfc').rates.interest_rate} (${loan('home', 'hdfc').rates.rate_type})`,
            `ICICI Bank home loan: ${loan('home', 'icici').rates.min_rate}% onwards (${loan('home', 'icici').rates.rate_type})`,
            `SBI home loan: ${loan('home', 'sbi').rates.interest_rate} [${loan('home', 'sbi').rates.rate_as_on}] - a revision may follow.`,
          ] },
        ],
        chips: ['Calculate home loan EMI', 'Compare home loan rates', 'RBI repo rate', 'Home loan prepayment charges', src, 'Menu'],
      });
    }

    // One specific rate or term
    const terms = [
      ['reverse_repo', /reverse repo/], ['sdf', /\bsdf\b|standing deposit/], ['msf', /\bmsf\b|marginal standing/], ['bank_rate', /bank rate/],
      ['crr', /\bcrr\b|cash reserve/], ['slr', /\bslr\b|statutory liquidity/], ['mclr_overnight', /\bmclr\b/], ['base_rate', /base rate/],
      ['fd_rate', /\bfd\b|fixed deposit|term deposit/], ['savings_rate', /saving/], ['repo', /\brepo\b|policy rate|benchmark rate/],
    ];
    if (/inflation|\bcpi\b|price rise/.test(t)) return reply({ cards: [outlook, allRates], chips: [...chips.slice(0, 3), src, 'Menu'] });
    if (/\bgdp\b|growth/.test(t)) return reply({ cards: [outlook], chips: ['RBI repo rate', ...chips.slice(0, 2), 'Menu'] });
    if (/\bmpc\b|monetary policy|decision|stance|meeting|vote|announce|latest policy/.test(t)) return reply({ cards: [decision, allRates], chips: [...chips, src] });
    for (const [k, re] of terms) {
      if (re.test(t) && RBI[k]) {
        return reply({
          cards: [{ heading: `${RBI[k].item}: ${v(k)}`, lines: [RBI[k].meaning, `Source checked on ${RBI[k].checked}.`].filter(Boolean) }, allRates],
          chips: k === 'repo' ? chips : ['RBI repo rate', ...chips.slice(0, 3), 'Menu'],
        });
      }
    }
    return reply({ cards: [allRates, decision, outlook], chips: [...chips, src] });
  },

  // "what about HDFC?", "and for car loan?" - repeats the last question with the new bank / loan type
  FollowUpSwitch: (p) => {
    const target = p.lastIntent && SWITCHABLE.includes(p.lastIntent) ? p.lastIntent : 'LoanSummary';
    const lt = p.ltSaid || p.memLoanType;
    const bank = p.bankSaid || p.memBank;
    if (!lt && !bank) return handlers.Help(p);
    const out = handlers[target]({ ...p, loanType: lt, bank: target === 'CompareRates' ? null : bank });
    out.switchedTo = target;
    out.ctx = { lt, bank };
    return out;
  },
};

// ======================= EMI flow =======================
function routeMidEmi(p) {
  const t = p.text.toLowerCase();
  const go = (name) => ({ ...handlers[name]({ ...p, loanType: p.ltSaid || p.memLoanType, bank: p.bankSaid }), emi: null });
  if (/^\s*(hi|hii|hello|hey|good (morning|evening|afternoon)|namaste)\b/.test(t)) return { ...handlers['Default Welcome Intent'](p), emi: null };
  if (/\brepo\b|\brbi\b|\bcrr\b|\bslr\b|\bmsf\b|\bsdf\b|bank rate|inflation/.test(t)) return { ...handlers.RBIRates(p), emi: null };
  if (/document|papers|\bkyc\b/.test(t)) return go('Documents');
  if (/processing|file charge/.test(t)) return go('ProcessingFee');
  if (/prepay|foreclos|close .*early|part[\s-]?pay/.test(t)) return go('Prepayment');
  if (/\blate\b|bounce|miss(ed)? (an )?emi|penal/.test(t)) return go('LatePayment');
  if (/moratorium|emi holiday/.test(t)) return go('Moratorium');
  if (/credit score|cibil/.test(t)) return go('CreditScore');
  if (/everything|full details|all about|details of/.test(t)) return go('LoanSummary');
  if (/compare|lowest|cheapest|best bank/.test(t)) return go('CompareRates');
  if (/interest rate|rate of interest|\broi\b|\brates?\b/.test(t)) return go('InterestRate');
  if (/eligib|qualify/.test(t)) return { ...reply({ heading: 'Eligibility check', lines: ['Tap below to start the eligibility check.'], chips: typeChips('Am I eligible for a {lt} loan') }), emi: null };
  if (UNSUPPORTED.test(t) && !p.ltSaid) return { ...handlers.UnsupportedLoan(p), emi: null };
  return null;
}

function emiFlow(p, body) {
  const ctx = findContext(body, EMI_CTX);
  const saved = (ctx && ctx.parameters) || {};
  const text = p.text || '';
  const restart = p.intent === 'EMICalculator' || p.intent === 'FallbackEMI' || /\b(calculate|calc|another|new|fresh)\b[^.]*\bemi\b|\bemi calculator\b/i.test(text);

  if (!restart && /^\s*(cancel|stop|exit|quit|menu|no|back)\b/i.test(text)) return { ...handlers.Help(p), emi: null };

  const st = restart
    ? { amount: null, months: null, rate: null, lt: p.ltSaid, bank: p.bankSaid }
    : { amount: toNum(saved.emi_amount), months: toNum(saved.emi_months), rate: toNum(saved.emi_rate), lt: normLoanType(saved.emi_loan_type), bank: normBank(saved.emi_bank) };
  if (restart) {
    if (p.amount) st.amount = p.amount;
    if (p.rate) st.rate = p.rate;
    if (p.tenure && typeof p.tenure === 'object' && toNum(p.tenure.amount)) st.months = /^mo/i.test(String(p.tenure.unit || '')) ? toNum(p.tenure.amount) : toNum(p.tenure.amount) * 12;
  }
  const expect = st.amount == null ? 'amount' : st.months == null ? 'tenure' : st.rate == null ? 'rate' : 'rate';
  const parsed = parseEmiText(text, expect);
  const gotSomething = parsed.amount != null || parsed.months != null || parsed.rate != null || parsed.ambiguous != null;

  if (!restart && !gotSomething) {
    const routed = routeMidEmi(p);
    if (routed) return routed;
    return { ...reply({ heading: 'EMI calculator closed', lines: ['I could not find a number in that. Please ask your question again, or pick an option below.'], chips: MENU }), emi: null };
  }

  if (parsed.amount != null) st.amount = parsed.amount;
  if (parsed.months != null) st.months = parsed.months;
  if (parsed.rate != null) st.rate = parsed.rate;
  st.lt = p.ltSaid || st.lt || null;
  st.bank = p.bankSaid || st.bank || null;
  // "Use SBI home loan rate" style button
  if (/\b(use|bank'?s?|their)\b.*\brate\b/i.test(text) && parsed.rate == null && st.lt) {
    const r = loan(st.lt, st.bank || 'sbi').rates.min_rate;
    if (typeof r === 'number') st.rate = r;
  }

  const notes = parsed.notes.length ? [`(I took ${parsed.notes.join(', and ')}.)`] : [];
  const problems = [];
  if (st.amount != null && (st.amount < 1000 || st.amount > 1e10)) { problems.push(`The loan amount ${rupees(st.amount)} looks wrong.`); st.amount = null; }
  if (st.months != null && (st.months < 1 || st.months > 480)) { problems.push(`The tenure must be between 1 month and 40 years.`); st.months = null; }
  if (st.rate != null && (st.rate <= 0 || st.rate > 50)) { problems.push(`The interest rate must be between 0.1% and 50% per year.`); st.rate = null; }

  const keep = (lifespan) => ({ lifespan, parameters: { emi_amount: st.amount ?? '', emi_months: st.months ?? '', emi_rate: st.rate ?? '', emi_loan_type: st.lt || '', emi_bank: st.bank || '' } });
  const sofar = [st.amount != null ? `Amount: ${rupees(st.amount)}` : null, st.months != null ? `Tenure: ${years(st.months)}` : null, st.rate != null ? `Rate: ${fmtRate(st.rate)}%` : null].filter(Boolean);
  const head = [...problems, ...notes, ...(sofar.length ? [sofar.join(' | ')] : [])];

  if (st.amount == null)
    return { ...reply({ heading: 'EMI calculator', lines: [...head, 'What is the loan amount? Type any amount, e.g. 16543, 3,50,000, 5 lakh or 1.2 crore.'], chips: ['1 lakh', '5 lakh', '10 lakh', '25 lakh', '50 lakh', '1 crore', 'Cancel'] }), emi: keep(3) };
  if (st.months == null) {
    const amb = parsed.ambiguous != null && st.rate == null ? [`Is ${fmtRate(parsed.ambiguous)} the interest rate or the number of years? Please type it with a word, e.g. "${fmtRate(parsed.ambiguous)}%" or "${fmtRate(parsed.ambiguous)} years".`] : ['For how long? e.g. 3 years, 18 months or 2.5 years.'];
    return { ...reply({ heading: 'EMI calculator', lines: [...head, ...amb], chips: ['1 year', '3 years', '5 years', '10 years', '20 years', '30 years', 'Cancel'] }), emi: keep(3) };
  }
  if (st.rate == null) {
    const chips = [];
    if (st.lt) for (const b of Object.keys(BANKS)) { const r = loan(st.lt, b).rates.min_rate; if (typeof r === 'number') chips.push(`${BANKS[b]} ${st.lt} loan rate ${fmtRate(r)}%`); }
    else chips.push(`SBI home loan rate ${fmtRate(loan('home', 'sbi').rates.min_rate)}%`, `SBI car loan rate ${fmtRate(loan('car', 'sbi').rates.min_rate)}%`, `SBI personal loan rate ${fmtRate(loan('personal', 'sbi').rates.min_rate)}%`);
    chips.push('9%', '10.5%', '12%', 'Cancel');
    return { ...reply({ heading: 'EMI calculator', lines: [...head, 'What is the interest rate per year? e.g. 10.5% - or tap a bank rate below.'], chips }), emi: keep(3) };
  }

  const e = emi(st.amount, st.rate, st.months);
  const total = e * st.months;
  const firstInterest = st.amount * (st.rate / 1200);
  const lines = [
    ...notes,
    `Loan amount: ${rupees(st.amount)}`,
    `Interest rate: ${fmtRate(st.rate)}% per year (reducing balance)`,
    `Tenure: ${years(st.months)}`,
    `👉 Monthly EMI: ${rupees(e)}`,
    `Total interest: ${rupees(total - st.amount)}`,
    `Total payable: ${rupees(total)}`,
    `In your first EMI, about ${rupees(firstInterest)} is interest and ${rupees(e - firstInterest)} repays the loan.`,
    'Processing fee and GST are not included. You can now type a change, e.g. "what if 9%" or "for 10 years".',
  ];
  const r1 = Math.max(0.5, st.rate - 1);
  return {
    ...reply({ heading: 'Your EMI', lines, chips: [`What if ${fmtRate(r1)}%`, `What if ${Math.round(st.months / 12) + 5} years`, 'Calculate another EMI', st.lt ? `Am I eligible for a ${st.lt} loan` : 'Check my eligibility', 'Menu'] }),
    emi: keep(2),
  };
}

// ======================= HTTP entry point =======================
exports.dialogflowWebhook = (req, res) => {
  try {
    const body = req.body || {};
    const p = getParams(body);
    let out;
    const unsupported = UNSUPPORTED.test(p.text) && !p.ltSaid;
    const emiCtx = findContext(body, EMI_CTX);

    if (p.intent === 'EMICalculator' || p.intent === 'EMIFollowup') out = emiFlow(p, body);
    else if (unsupported && !['Eligibility', 'Help', 'Default Welcome Intent', 'AboutBot', 'CreditScore'].includes(p.intent)) out = handlers.UnsupportedLoan(p);
    else if (p.intent === 'Default Fallback Intent') {
      // Smart fallback: numbers -> EMI; a loan type or bank -> loan details
      const parsed = parseEmiText(p.text, null);
      if (parsed.amount != null || (parsed.rate != null && parsed.months != null)) out = emiFlow({ ...p, intent: 'FallbackEMI' }, body);
      else if (p.ltSaid) out = handlers.LoanSummary({ ...p, loanType: p.ltSaid, bank: p.bankSaid });
      else if (p.bankSaid) out = reply({ heading: `${BANKS[p.bankSaid]} loans`, lines: ['Which loan would you like to know about?'], chips: LOAN_TYPES.map((lt) => `Everything about ${BANKS[p.bankSaid]} ${lt} loan`) });
      else out = reply({ heading: "Sorry, I didn't get that", lines: ['I can help with Home, Personal, Car and Education loans from SBI, HDFC Bank and ICICI Bank. Try asking in a different way, or tap an option:'], chips: MENU });
    } else if (handlers[p.intent]) out = handlers[p.intent](p);
    else out = handlers.Help(p);

    // Other banks we don't cover
    if (OTHER_BANKS.test(p.text) && !p.bankSaid && out.messages) {
      const note = `Note: I only have data for SBI, HDFC Bank and ICICI Bank, so I am showing those.`;
      out.messages[0].payload.richContent[0][0].text.unshift(note);
      out.plain = note + '\n' + out.plain;
    }

    const outputContexts = [];
    if (body.session) {
      const lastIntent = out.switchedTo || (SWITCHABLE.includes(p.intent) ? p.intent : p.lastIntent || '');
      const c = out.ctx || { lt: p.ltSaid || p.memLoanType, bank: p.bankSaid || (p.ltSaid ? null : p.memBank) };
      outputContexts.push({ name: `${body.session}/contexts/${LOAN_CTX}`, lifespanCount: 5, parameters: { loan_type: c.lt || '', bank: c.bank || '', last_intent: lastIntent } });
      if (out.emi) outputContexts.push({ name: `${body.session}/contexts/${EMI_CTX}`, lifespanCount: out.emi.lifespan, parameters: out.emi.parameters });
      else if (out.emi === null || emiCtx) outputContexts.push({ name: `${body.session}/contexts/${EMI_CTX}`, lifespanCount: 0 });
    }
    res.json({ fulfillmentText: out.plain, fulfillmentMessages: out.messages, outputContexts });
  } catch (err) {
    console.error(err);
    res.json({ fulfillmentText: 'Sorry, something went wrong on my side. Please try again or type "menu".' });
  }
};

exports._internal = { handlers, getParams, emi, parseMoney, parseEmiText, emiFlow, normLoanType, normBank, normEmployment };
