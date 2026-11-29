// Loan Assistant - Dialogflow ES fulfillment webhook (v2)
// Reads all bank data from loan_data.json and replies with rich cards and quick-reply buttons
// for Dialogflow Messenger. Works on Vercel (api/webhook.js) or Google Cloud Functions.

const DATA = require('./loan_data.json');
const BANKS = DATA.meta.banks; // { sbi: 'SBI', hdfc: 'HDFC Bank', icici: 'ICICI Bank' }
const LOAN_TYPES = DATA.meta.loan_types; // ['home', 'personal', 'car', 'education']
const DISCLAIMER = DATA.meta.disclaimer;
const LAST_CHECKED = DATA.meta.last_checked;
const LOAN_CTX = 'loan-ctx'; // remembers loan type and bank
const EMI_CTX = 'emi-pending'; // remembers EMI details while we collect them

// ---------------- helpers ----------------
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const rupees = (n) => 'Rs ' + Math.round(n).toLocaleString('en-IN');
const isBlank = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
const show = (v) => {
  if (isBlank(v)) return 'Not stated on the bank website - please confirm with the bank';
  const s = String(v);
  return s.startsWith('Not stated') ? 'Not stated on the bank website - please confirm with the bank' : s;
};
const loan = (lt, b) => DATA.loans[lt][b];

function normLoanType(v) {
  if (isBlank(v)) return null;
  const s = String(v).toLowerCase();
  if (/\b(home|house|housing|flat|property)\b/.test(s)) return 'home';
  if (/\bpersonal\b/.test(s)) return 'personal';
  if (/\b(car|auto|vehicle)\b/.test(s)) return 'car';
  if (/\b(education|edu|student|study|college)\b/.test(s)) return 'education';
  return LOAN_TYPES.includes(s) ? s : null;
}

function normBank(v) {
  if (isBlank(v)) return null;
  const s = String(v).toLowerCase();
  if (/\b(sbi|state bank)\b/.test(s)) return 'sbi';
  if (/\bhdfc\b/.test(s)) return 'hdfc';
  if (/\bicici\b/.test(s)) return 'icici';
  return null;
}

function normEmployment(v) {
  if (isBlank(v)) return null;
  const s = String(v).toLowerCase();
  if (/student|studying|college/.test(s)) return 'student';
  if (/self|business|professional|freelanc|own/.test(s)) return 'self_employed';
  if (/salar|job|employ|service|working/.test(s)) return 'salaried';
  return null;
}

// Money: 500000, "5,00,000", "5 lakh", "5L", "1.2 crore", "50k". Words like "none" / "no" mean 0.
function parseMoney(v) {
  if (isBlank(v)) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'object' && v.amount !== undefined) return Number(v.amount);
  const s = String(v).toLowerCase().replace(/,/g, '').replace(/rs\.?|₹|inr|rupees?/g, ' ').trim();
  if (/^(no|none|nil|zero|nothing|na|n\/a)\b/.test(s)) return 0;
  const m = s.match(/(\d+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|lac|l|k|thousand)?\b/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const u = m[2] || '';
  if (u.startsWith('cr')) return n * 1e7;
  if (u.startsWith('la') || u === 'l') return n * 1e5;
  if (u === 'k' || u === 'thousand') return n * 1e3;
  return n;
}

// Pulls loan amount, tenure (months) and rate (%) out of free text like
// "EMI for 10 lakh for 5 years at 9%". `expect` says which value a bare number belongs to.
function parseEmiText(text, expect) {
  const out = {};
  let s = String(text || '').toLowerCase().replace(/,/g, '');

  const amt = s.match(/(?:rs\.?|₹)?\s*(\d+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|lac|l|k|thousand)\b/);
  if (amt) {
    out.amount = parseMoney(amt[0]);
    s = s.replace(amt[0], ' ');
  }
  const ten = s.match(/(\d+(?:\.\d+)?)\s*(years?|yrs?|yr|y|months?|mos?|mo|m)\b/);
  if (ten) {
    const n = parseFloat(ten[1]);
    out.months = ten[2].startsWith('m') ? Math.round(n) : Math.round(n * 12);
    s = s.replace(ten[0], ' ');
  }
  const rate = s.match(/(\d+(?:\.\d+)?)\s*(%|percent|per cent|pc|p\.?a\.?)/) || s.match(/(?:at|rate|roi|interest)\D{0,12}(\d+(?:\.\d+)?)/);
  if (rate) {
    out.rate = parseFloat(rate[1]);
    s = s.replace(rate[0], ' ');
  }
  // Bare numbers left over
  const bare = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number);
  for (const n of bare) {
    if (out.amount === undefined && (n >= 10000 || (expect === 'amount' && n > 0))) {
      out.amount = n >= 10000 ? n : n * 1e5; // "10" when asked for amount = 10 lakh
      if (n < 10000) out.amountGuessed = true;
    } else if (out.months === undefined && expect === 'tenure' && n > 0 && n <= 480) {
      out.months = n <= 40 ? Math.round(n * 12) : Math.round(n); // small = years, large = months
    } else if (out.rate === undefined && (expect === 'rate' || (n > 0 && n <= 30 && out.amount !== undefined && out.months !== undefined)) && n <= 40) {
      out.rate = n;
    }
  }
  return out;
}

function emi(principal, annualRatePct, months) {
  const r = annualRatePct / 12 / 100;
  if (r === 0) return principal / months;
  const f = Math.pow(1 + r, months);
  return (principal * r * f) / (f - 1);
}

function findContext(body, name) {
  const list = (body.queryResult && body.queryResult.outputContexts) || [];
  return list.find((c) => c.name && c.name.endsWith('/contexts/' + name));
}

function getParams(body) {
  const qr = body.queryResult || {};
  const p = qr.parameters || {};
  const loanCtx = findContext(body, LOAN_CTX);
  const remembered = (loanCtx && loanCtx.parameters) || {};
  const text = qr.queryText || '';
  // Only loan type and bank are remembered between questions. Numbers always come from THIS question.
  // The bank is remembered only for short follow-ups ("what documents?") - not when a new loan type is named.
  const ltSaid = normLoanType(p.loan_type) || normLoanType(text);
  const bankSaid = normBank(p.bank) || normBank(text);
  const intentName = (qr.intent && qr.intent.displayName) || '';
  const noBankMemory = ['Eligibility', 'CompareRates', 'CreditScore'].includes(intentName);
  return {
    loanType: ltSaid || normLoanType(remembered.loan_type),
    bank: bankSaid || (ltSaid || noBankMemory ? null : normBank(remembered.bank)),
    intent: (qr.intent && qr.intent.displayName) || '',
    text,
    loanTypeSaid: normLoanType(p.loan_type) || normLoanType(text),
    bankSaid: normBank(p.bank) || normBank(text),
    employment: normEmployment(p.employment_type),
    age: isBlank(p.age) ? null : parseFloat(p.age),
    income: parseMoney(p.income),
    existingEmi: parseMoney(p.existing_emi),
    creditScore: isBlank(p.credit_score) ? null : parseFloat(p.credit_score),
    amount: parseMoney(p.amount),
    rate: isBlank(p.rate) ? null : parseFloat(String(p.rate)),
    tenure: p.tenure,
  };
}

// ---------------- reply builders ----------------
const MENU = ['Interest rates', 'Check my eligibility', 'Calculate EMI', 'Documents needed', 'Processing fees', 'Credit score needed', 'Everything about a loan'];

function nextChips(lt, bank) {
  if (!lt) return MENU.slice(0, 5);
  const chips = [];
  if (bank) chips.push(`Everything about ${BANKS[bank]} ${lt} loan`);
  else chips.push(`Compare ${lt} loan rates`);
  chips.push(`Am I eligible for a ${lt} loan`, `Documents for ${lt} loan`, 'Calculate EMI', 'Menu');
  return chips;
}

const typeChips = (pattern) => LOAN_TYPES.map((lt) => pattern.replace('{lt}', lt).replace('{LT}', title(lt)));
const bankChips = (pattern, lt) => Object.keys(BANKS).map((b) => pattern.replace('{bank}', BANKS[b]).replace('{lt}', lt));

function reply({ heading, lines = [], chips = [], link, linkText }) {
  const plain = [heading, ...lines].filter(Boolean).join('\n');
  const card = [{ type: 'description', title: heading || '', text: lines }];
  if (link) card.push({ type: 'button', icon: { type: 'launch', color: '#0B5CAD' }, text: linkText || 'Open official bank page', link });
  const richContent = [card];
  if (chips.length) richContent.push([{ type: 'chips', options: chips.slice(0, 7).map((t) => ({ text: t })) }]);
  return { plain, messages: [{ payload: { richContent } }] };
}

const firstSource = (lt, b) => (loan(lt, b).source || [])[0];

// ---------------- intent handlers ----------------
const handlers = {
  'Default Welcome Intent': () =>
    reply({
      heading: 'Hello! I am your Loan Assistant 👋',
      lines: [
        'I can explain interest rates, eligibility, documents, charges, repayment and EMI for Home, Personal, Car and Education loans from SBI, HDFC Bank and ICICI Bank.',
        'Tap a button below or type your question.',
      ],
      chips: MENU,
    }),

  Help: () =>
    reply({
      heading: 'Here is what I can help with',
      lines: [
        '• Interest rates and comparing banks',
        '• Eligibility check (age, income, EMIs, credit score)',
        '• Documents checklist',
        '• Processing fee, prepayment, foreclosure and late-payment charges',
        '• Tenure, moratorium and repayment',
        '• EMI calculator',
        '• Full details of any loan, e.g. "Everything about SBI home loan"',
        '• General questions: credit score, EMI, FOIR, collateral, tax benefits and more',
      ],
      chips: MENU,
    }),

  'Default Fallback Intent': () =>
    reply({
      heading: "Sorry, I didn't get that",
      lines: ['I can help with Home, Personal, Car and Education loans from SBI, HDFC Bank and ICICI Bank. Try one of these:'],
      chips: MENU,
    }),

  LoanTypes: () =>
    reply({
      heading: 'Loans I can help with',
      lines: ['🏠 Home Loan', '👤 Personal Loan', '🚗 Car Loan', '🎓 Education Loan', 'Banks: SBI, HDFC Bank and ICICI Bank.'],
      chips: typeChips('Everything about {lt} loan'),
    }),

  InterestRate: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Which loan?', lines: ['Choose a loan to see interest rates:'], chips: typeChips('{LT} loan interest rate') });
    const banks = bank ? [bank] : Object.keys(BANKS);
    const lines = banks.map((b) => {
      const r = loan(loanType, b).rates;
      return `${BANKS[b]}: ${r.interest_rate} (${r.rate_type}) [${r.rate_as_on}]`;
    });
    lines.push('Your actual rate depends on your credit score, income and profile.');
    return reply({ heading: `${title(loanType)} loan interest rates`, lines, chips: nextChips(loanType, bank), link: bank ? firstSource(loanType, bank) : null });
  },

  CompareRates: ({ loanType }) => {
    if (!loanType) return reply({ heading: 'Compare which loan?', lines: ['Choose a loan type:'], chips: typeChips('Compare {lt} loan rates') });
    const list = Object.keys(BANKS)
      .map((b) => ({ b, r: loan(loanType, b).rates }))
      .sort((x, y) => (x.r.min_rate ?? 99) - (y.r.min_rate ?? 99));
    const lines = list.map((x) => `${BANKS[x.b]}: from ${typeof x.r.min_rate === 'number' ? x.r.min_rate.toFixed(2) + '%' : 'n/a'}${typeof x.r.max_rate === 'number' ? ' up to ' + x.r.max_rate.toFixed(2) + '%' : ''}`);
    lines.push('The lowest starting rate is not always the cheapest overall. Also compare processing fee and prepayment charges.');
    return reply({ heading: `${title(loanType)} loan rates (lowest first)`, lines, chips: [...bankChips('Everything about {bank} {lt} loan', loanType), `${title(loanType)} loan processing fee`, 'Calculate EMI'] });
  },

  Documents: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Documents for which loan?', lines: ['Choose a loan:'], chips: typeChips('Documents for {lt} loan') });
    if (!bank) return reply({ heading: `Documents for ${loanType} loan`, lines: ['Which bank?'], chips: bankChips('Documents for {bank} {lt} loan', loanType) });
    const docs = loan(loanType, bank).documents || [];
    const lines = docs.map((d) => `• ${d.applicant_type}: ${d.list}`);
    return reply({ heading: `Documents: ${BANKS[bank]} ${title(loanType)} Loan`, lines, chips: nextChips(loanType, bank), link: firstSource(loanType, bank) });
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
    for (const b of bank ? [bank] : Object.keys(BANKS)) {
      const c = loan(loanType, b).charges;
      lines.push(`${BANKS[b]} - Part-payment: ${show(c.part_prepayment)}`, `${BANKS[b]} - Full closure: ${show(c.foreclosure)}`);
    }
    return reply({ heading: `${title(loanType)} loan prepayment and foreclosure`, lines, chips: [`${title(loanType)} loan late payment charges`, ...nextChips(loanType, bank).slice(0, 4)] });
  },

  LatePayment: ({ loanType, bank }) => {
    if (!loanType) return reply({ heading: 'Late payment for which loan?', lines: ['Choose a loan:'], chips: typeChips('{LT} loan late payment charges') });
    const lines = [];
    for (const b of bank ? [bank] : Object.keys(BANKS)) {
      const c = loan(loanType, b).charges;
      lines.push(`${BANKS[b]} - Late payment: ${show(c.late_payment)}`, `${BANKS[b]} - EMI bounce: ${show(c.emi_bounce)}`);
    }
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
    if (!bank) return reply({ heading: `${title(loanType)} loan`, lines: ['Which bank?'], chips: bankChips('Everything about {bank} {lt} loan', loanType) });
    const L = loan(loanType, bank);
    const r = L.rates, e = L.eligibility, c = L.charges, p = L.repayment;
    const lines = [
      `📌 Scheme: ${show(r.scheme)}`,
      `💰 Interest rate: ${show(r.interest_rate)} (${show(r.rate_type)}) [${show(r.rate_as_on)}]`,
      `🏦 Loan amount: ${show(r.loan_amount)}`,
      `⏳ Maximum tenure: ${show(p.max_tenure)}`,
      `✅ Who can apply: ${show(e.who_can_apply)}`,
      `🎂 Age: ${show(e.min_age)} to ${show(e.max_age)}`,
      `💼 Minimum income: ${show(e.min_income)}`,
      `📈 Credit score: ${show(e.credit_score)}`,
      `📄 Documents: ${(L.documents || []).map((d) => `${d.applicant_type}: ${d.list}`).join(' | ')}`,
      `🧾 Processing fee: ${show(c.processing_fee)}`,
      `↩️ Part-prepayment: ${show(c.part_prepayment)}`,
      `🔒 Full closure: ${show(c.foreclosure)}`,
      `⚠️ Late payment: ${show(c.late_payment)}`,
      `🔁 Repayment: ${show(p.how_you_repay)}${isBlank(p.moratorium) || p.moratorium === '-' ? '' : '; moratorium: ' + show(p.moratorium)}`,
    ];
    if (r.notes && r.notes !== '-') lines.push(`ℹ️ Note: ${r.notes}`);
    lines.push(`Data checked on ${LAST_CHECKED}. ${DISCLAIMER}`);
    return reply({
      heading: `${BANKS[bank]} ${title(loanType)} Loan - full details`,
      lines,
      chips: [`Am I eligible for a ${loanType} loan`, 'Calculate EMI', `Compare ${loanType} loan rates`, 'Menu'],
      link: firstSource(loanType, bank),
      linkText: `Open ${BANKS[bank]} official page`,
    });
  },

  CreditScore: ({ loanType, bank, creditScore }) => {
    const lines = [];
    if (creditScore) {
      let verdict;
      if (creditScore >= 750) verdict = 'Excellent - you should get good offers and lower rates.';
      else if (creditScore >= 700) verdict = 'Good - most banks accept this.';
      else if (creditScore >= 650) verdict = 'Fair - approval is possible but the rate may be higher.';
      else verdict = 'Low - approval may be difficult. Improve your score or add a co-applicant with a good score.';
      lines.push(`Your score ${creditScore}: ${verdict}`);
    }
    const types = loanType ? [loanType] : LOAN_TYPES.filter((t) => t !== 'education');
    for (const lt of types) {
      for (const b of bank ? [bank] : Object.keys(BANKS)) {
        const rules = loan(lt, b).rules || {};
        const mins = ['salaried', 'self_employed', 'student']
          .filter((k) => rules[k] && typeof rules[k] === 'object' && rules[k].min_credit_score)
          .map((k) => `${rules[k].min_credit_score}+ (${k.replace('_', '-')})`);
        if (mins.length) lines.push(`${BANKS[b]} ${lt} loan: ${mins.join(', ')}`);
      }
    }
    if (lines.length <= (creditScore ? 1 : 0)) lines.push('The bank does not state a fixed minimum on its website.');
    lines.push('In general, banks prefer a CIBIL score of 700-750 or more. A score of 750+ usually gets the best rates.');
    return reply({
      heading: loanType ? `Credit score for a ${loanType} loan` : 'Credit score needed for a loan',
      lines,
      chips: ['How can I improve my credit score', loanType ? `Am I eligible for a ${loanType} loan` : 'Check my eligibility', 'What is a good CIBIL score', 'Menu'],
    });
  },

  Eligibility: (p) => {
    const { loanType, bank } = p;
    if (!loanType) return reply({ heading: 'Eligibility for which loan?', lines: ['Choose a loan:'], chips: typeChips('Am I eligible for a {lt} loan') });
    if (!p.employment) return reply({ heading: 'One more detail', lines: ['Are you salaried, self-employed or a student? Please start again and choose one.'], chips: [`Am I eligible for a ${loanType} loan`] });
    if (loanType !== 'education' && p.employment === 'student')
      return reply({
        heading: 'Students and this loan',
        lines: [`A ${loanType} loan needs a regular income, so students usually apply with an earning parent as the main applicant.`, 'If you need money for your studies, check the Education Loan.'],
        chips: ['Am I eligible for an education loan', 'Everything about education loan', 'Menu'],
      });
    if (p.age === null || isNaN(p.age)) return reply({ heading: 'Age missing', lines: ['Please start again and type your age as a number, e.g. 28.'], chips: [`Am I eligible for a ${loanType} loan`] });
    if (loanType !== 'education' && (p.income === null || isNaN(p.income)))
      return reply({ heading: 'Income not understood', lines: ['Please start again and type your monthly income like 35000 or 35k or 1.2 lakh.'], chips: [`Am I eligible for a ${loanType} loan`] });

    const income = p.income || 0;
    const existing = p.existingEmi || 0;
    const lines = [];
    for (const b of bank ? [bank] : Object.keys(BANKS)) {
      const L = loan(loanType, b);
      const type = loanType === 'education' ? 'student' : p.employment;
      const rule = L.rules[type];
      if (rule === 'not_offered') { lines.push(`❌ ${BANKS[b]}: not offered to ${type.replace('_', '-')} applicants.`); continue; }
      if (!rule) { lines.push(`❔ ${BANKS[b]}: exact rules not published. Criteria: ${show(L.eligibility.who_can_apply)}.`); continue; }
      const problems = [];
      if (rule.min_age && p.age < rule.min_age) problems.push(`minimum age is ${rule.min_age}`);
      if (rule.max_age && p.age > rule.max_age) problems.push(`maximum age is ${rule.max_age}`);
      if (loanType !== 'education' && rule.min_monthly_income && income < rule.min_monthly_income) problems.push(`minimum income is about ${rupees(rule.min_monthly_income)}/month`);
      if (rule.min_credit_score && p.creditScore && p.creditScore < rule.min_credit_score) problems.push(`credit score of ${rule.min_credit_score}+ is preferred`);
      if (loanType !== 'education' && income > 0 && existing / income > rule.max_emi_ratio) problems.push(`your current EMIs are over ${Math.round(rule.max_emi_ratio * 100)}% of income`);
      if (problems.length) { lines.push(`⚠️ ${BANKS[b]}: may NOT meet the criteria (${problems.join('; ')}).`); continue; }
      let extra = '';
      if (loanType === 'education') extra = ` A parent/guardian co-borrower is needed. ${show(L.eligibility.max_emi_loan_limit)}.`;
      else {
        const room = income * rule.max_emi_ratio - existing;
        if (room > 0) extra = ` You could afford a new EMI of up to about ${rupees(room)}/month.`;
      }
      lines.push(`✅ ${BANKS[b]}: you MAY be eligible.${extra}`);
    }
    lines.push(DISCLAIMER);
    return reply({
      heading: `${title(loanType)} loan eligibility`,
      lines,
      chips: ['Calculate EMI', `Documents for ${loanType} loan`, `Credit score needed for ${loanType} loan`, `Compare ${loanType} loan rates`, 'Menu'],
    });
  },
};

// ---------------- EMI flow (collects amount, tenure and rate over several messages) ----------------
function emiFlow(p, body) {
  const ctx = findContext(body, EMI_CTX);
  const saved = (ctx && ctx.parameters) || {};
  const starting = p.intent === 'EMICalculator';
  const text = p.text || '';

  if (/\b(cancel|stop|exit|quit|menu)\b/i.test(text) && !starting) {
    return { ...handlers.Help(), emi: null };
  }

  // Start fresh when the EMI question is asked again; otherwise continue with what we saved.
  const st = starting
    ? { amount: null, months: null, rate: null, loanType: p.loanTypeSaid, bank: p.bankSaid }
    : { amount: saved.emi_amount ?? null, months: saved.emi_months ?? null, rate: saved.emi_rate ?? null, loanType: saved.emi_loan_type || null, bank: saved.emi_bank || null };

  // Values Dialogflow already extracted (older agent versions), then free text.
  if (starting) {
    if (p.amount) st.amount = p.amount;
    if (p.rate) st.rate = p.rate;
    if (p.tenure) {
      const t = typeof p.tenure === 'object' ? p.tenure : { amount: parseFloat(p.tenure), unit: /month/i.test(String(p.tenure)) ? 'mo' : 'yr' };
      if (t.amount) st.months = String(t.unit || '').toLowerCase().startsWith('mo') ? Math.round(t.amount) : Math.round(t.amount * 12);
    }
  }
  const expect = st.amount == null ? 'amount' : st.months == null ? 'tenure' : st.rate == null ? 'rate' : null;
  const parsed = parseEmiText(text, starting ? null : expect);
  let guessNote = '';
  if (parsed.amount != null) { st.amount = parsed.amount; if (parsed.amountGuessed) guessNote = `(I took that as ${rupees(parsed.amount)}.) `; }
  if (parsed.months != null) st.months = parsed.months;
  if (parsed.rate != null) st.rate = parsed.rate;

  // "Use SBI home loan rate" button
  const lt = normLoanType(text) || st.loanType;
  const bk = normBank(text) || st.bank;
  if (st.rate == null && /\buse\b/i.test(text) && lt) {
    const r = loan(lt, bk || 'sbi').rates.min_rate;
    if (typeof r === 'number') st.rate = r;
  }
  st.loanType = lt || null;
  st.bank = bk || null;

  // The user asked something else in the middle of the EMI questions: stop the calculator.
  const gotSomething = parsed.amount != null || parsed.months != null || parsed.rate != null || /\buse\b/i.test(text);
  if (!starting && !gotSomething && !/\d/.test(text))
    return { ...reply({ heading: 'EMI calculator stopped', lines: ['No problem - please ask your question again, or pick an option below.'], chips: MENU }), emi: null };

  const keep = (lifespan) => ({ name: EMI_CTX, lifespan, parameters: { emi_amount: st.amount, emi_months: st.months, emi_rate: st.rate, emi_loan_type: st.loanType || '', emi_bank: st.bank || '' } });

  if (st.amount == null)
    return { ...reply({ heading: 'EMI calculator', lines: [guessNote + 'What is the loan amount? (e.g. 5 lakh, 500000 or 1.2 crore)'], chips: ['5 lakh', '10 lakh', '25 lakh', '50 lakh', 'Cancel'] }), emi: keep(3) };
  if (st.months == null)
    return { ...reply({ heading: 'EMI calculator', lines: [`${guessNote}Loan amount: ${rupees(st.amount)}.`, 'For how long? (e.g. 3 years or 36 months)'], chips: ['3 years', '5 years', '10 years', '20 years', 'Cancel'] }), emi: keep(3) };
  if (st.rate == null) {
    const chips = ['8.5%', '9.5%', '10.5%', '12%'];
    if (!st.loanType) chips.push('Cancel');
    if (st.loanType) for (const b of Object.keys(BANKS)) if (typeof loan(st.loanType, b).rates.min_rate === 'number') chips.push(`Use ${BANKS[b]} ${st.loanType} loan rate`);
    return { ...reply({ heading: 'EMI calculator', lines: [`${guessNote}Loan amount: ${rupees(st.amount)}, tenure: ${st.months} months.`, 'What is the interest rate per year? (e.g. 10.5%)'], chips }), emi: keep(3) };
  }
  if (st.amount <= 0 || st.months <= 0 || st.rate < 0 || st.rate > 40)
    return { ...reply({ heading: 'Please check the numbers', lines: ['The amount, tenure or rate looks wrong. Let us start again.'], chips: ['Calculate EMI'] }), emi: keep(0) };

  const e = emi(st.amount, st.rate, st.months);
  const total = e * st.months;
  const lines = [
    `Loan amount: ${rupees(st.amount)}`,
    `Interest rate: ${st.rate}% per year`,
    `Tenure: ${st.months} months (${(st.months / 12).toFixed(st.months % 12 ? 1 : 0)} years)`,
    `👉 Monthly EMI: ${rupees(e)}`,
    `Total interest: ${rupees(total - st.amount)}`,
    `Total payable: ${rupees(total)}`,
    'Processing fee and GST are not included.',
  ];
  const ltChip = st.loanType ? `Am I eligible for a ${st.loanType} loan` : 'Check my eligibility';
  return { ...reply({ heading: 'Your EMI', lines: guessNote ? [guessNote.trim(), ...lines] : lines, chips: ['Calculate another EMI', ltChip, st.loanType ? `Compare ${st.loanType} loan rates` : 'Interest rates', 'Menu'] }), emi: keep(0) };
}

// ---------------- the HTTP function ----------------
exports.dialogflowWebhook = (req, res) => {
  try {
    const body = req.body || {};
    const p = getParams(body);
    let out;
    if (p.intent === 'EMICalculator' || p.intent === 'EMIFollowup') out = emiFlow(p, body);
    else if (handlers[p.intent]) out = handlers[p.intent](p);
    else out = handlers['Default Fallback Intent']();

    const outputContexts = [];
    if (body.session) {
      if (p.loanType || p.bank)
        outputContexts.push({ name: `${body.session}/contexts/${LOAN_CTX}`, lifespanCount: 5, parameters: { loan_type: p.loanType || '', bank: p.bank || '' } });
      if (out.emi)
        outputContexts.push({ name: `${body.session}/contexts/${EMI_CTX}`, lifespanCount: out.emi.lifespan, parameters: out.emi.parameters });
      else if (out.emi === null || findContext(body, EMI_CTX))
        outputContexts.push({ name: `${body.session}/contexts/${EMI_CTX}`, lifespanCount: 0 });
    }
    res.json({ fulfillmentText: out.plain, fulfillmentMessages: out.messages, outputContexts });
  } catch (err) {
    console.error(err);
    res.json({ fulfillmentText: 'Sorry, something went wrong. Please try again.' });
  }
};

exports._internal = { handlers, getParams, emi, parseMoney, parseEmiText, emiFlow };
