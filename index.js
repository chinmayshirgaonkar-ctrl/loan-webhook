// Dialogflow ES fulfillment webhook for the Loan Assistant chatbot.
// Reads all answers from loan_data.json (made from the Excel sheet).
// Deploy as a Google Cloud Function (Node.js 20+), entry point: dialogflowWebhook

const DATA = require('./loan_data.json');
const BANKS = DATA.meta.banks;               // { sbi: 'SBI', hdfc: 'HDFC Bank', icici: 'ICICI Bank' }
const LOAN_TYPES = DATA.meta.loan_types;     // ['home', 'personal', 'car', 'education']
const DISCLAIMER = DATA.meta.disclaimer;
const CTX = 'loan-ctx';                      // context that remembers loan type and bank

// ---------- small helpers ----------
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const show = (v) => (v === null || v === undefined || v === '' ? 'not stated' : String(v));
const rupees = (n) => 'Rs ' + Math.round(n).toLocaleString('en-IN');

function normLoanType(v) {
  if (!v) return null;
  const s = String(v).toLowerCase();
  if (s.includes('home') || s.includes('house') || s.includes('housing')) return 'home';
  if (s.includes('personal')) return 'personal';
  if (s.includes('car') || s.includes('auto') || s.includes('vehicle')) return 'car';
  if (s.includes('edu') || s.includes('student') || s.includes('study')) return 'education';
  return LOAN_TYPES.includes(s) ? s : null;
}

function normBank(v) {
  if (!v) return null;
  const s = String(v).toLowerCase();
  if (s.includes('sbi') || s.includes('state bank')) return 'sbi';
  if (s.includes('hdfc')) return 'hdfc';
  if (s.includes('icici')) return 'icici';
  return null;
}

function normEmployment(v) {
  if (!v) return null;
  const s = String(v).toLowerCase();
  if (s.includes('student') || s.includes('studying') || s.includes('college')) return 'student';
  if (s.includes('self') || s.includes('business') || s.includes('professional') || s.includes('freelance')) return 'self_employed';
  if (s.includes('salar') || s.includes('job') || s.includes('employ') || s.includes('naukri')) return 'salaried';
  return null;
}

// Understands 500000, "5 lakh", "5L", "1.2 crore", "1 cr", "50k"
function parseAmount(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'object' && v.amount !== undefined) return Number(v.amount);
  const s = String(v).toLowerCase().replace(/,/g, '').replace(/rs\.?|₹|inr/g, '').trim();
  const m = s.match(/([\d.]+)\s*(crore|cr|lakh|lac|l|k|thousand)?/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2] || '';
  if (unit.startsWith('cr')) return n * 1e7;
  if (unit.startsWith('la') || unit === 'l') return n * 1e5;
  if (unit === 'k' || unit === 'thousand') return n * 1e3;
  return n;
}

// Tenure in months, from a number (years) or @sys.duration {amount, unit}
function parseTenureMonths(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'object' && v.amount !== undefined) {
    const u = String(v.unit || '').toLowerCase();
    if (u.startsWith('mo')) return Number(v.amount);
    return Number(v.amount) * 12; // default: years
  }
  const s = String(v).toLowerCase();
  const n = parseFloat(s);
  if (isNaN(n)) return null;
  return s.includes('month') ? n : n * 12;
}

// EMI = P x r x (1+r)^n / ((1+r)^n - 1)
function emi(principal, annualRatePct, months) {
  const r = annualRatePct / 12 / 100;
  if (r === 0) return principal / months;
  const f = Math.pow(1 + r, months);
  return (principal * r * f) / (f - 1);
}

// Reads parameters from this request, then falls back to what we remembered in the context.
function getParams(body) {
  const qr = body.queryResult || {};
  const p = Object.assign({}, qr.parameters || {});
  const ctx = (qr.outputContexts || []).find((c) => c.name && c.name.endsWith('/contexts/' + CTX));
  const remembered = (ctx && ctx.parameters) || {};
  const pick = (k) => (p[k] !== undefined && p[k] !== '' ? p[k] : remembered[k]);
  return {
    intent: (qr.intent && qr.intent.displayName) || '',
    queryText: qr.queryText || '',
    loanType: normLoanType(pick('loan_type')) || normLoanType(qr.queryText),
    bank: normBank(pick('bank')) || normBank(qr.queryText),
    employment: normEmployment(pick('employment_type')),
    age: pick('age') !== undefined && pick('age') !== '' ? Number(pick('age')) : null,
    income: parseAmount(pick('income')),
    existingEmi: parseAmount(pick('existing_emi')),
    creditScore: pick('credit_score') ? Number(pick('credit_score')) : null,
    amount: parseAmount(pick('amount')),
    rate: pick('rate') !== undefined && pick('rate') !== '' ? parseFloat(pick('rate')) : null,
    tenureMonths: parseTenureMonths(pick('tenure')),
  };
}

const banksFor = (bank) => (bank ? [bank] : Object.keys(BANKS));
const askLoanType = 'Which loan do you mean: Home, Personal, Car or Education loan?';

// ---------- answers for each intent ----------
const handlers = {
  LoanTypes: () =>
    'I can help with Home Loan, Personal Loan, Car Loan and Education Loan from SBI, HDFC Bank and ICICI Bank. Which one would you like to know about?',

  InterestRate: ({ loanType, bank }) => {
    if (!loanType) return askLoanType;
    const lines = banksFor(bank).map((b) => {
      const r = DATA.loans[loanType][b].rates;
      return `${BANKS[b]}: ${r.interest_rate} (${r.rate_type}). [${r.rate_as_on}]`;
    });
    return `${title(loanType)} loan interest rates:\n${lines.join('\n')}\nYour actual rate depends on your credit score and profile.`;
  },

  CompareRates: ({ loanType }) => {
    if (!loanType) return askLoanType;
    const list = Object.keys(BANKS)
      .map((b) => ({ b, min: DATA.loans[loanType][b].rates.min_rate }))
      .filter((x) => typeof x.min === 'number')
      .sort((a, b) => a.min - b.min);
    const lines = list.map((x) => `${BANKS[x.b]}: from ${x.min.toFixed(2)}%`);
    return `${title(loanType)} loan starting rates (lowest first):\n${lines.join('\n')}\nThe lowest starting rate is not always the cheapest overall. Also compare the processing fee and prepayment charges.`;
  },

  Documents: ({ loanType, bank }) => {
    if (!loanType) return askLoanType;
    const b = bank || 'sbi';
    const docs = DATA.loans[loanType][b].documents || [];
    const lines = docs.map((d) => `• ${d.applicant_type}: ${d.list}`);
    const more = bank ? '' : '\n(Showing SBI. Say "HDFC" or "ICICI" to see other banks.)';
    return `Documents for ${BANKS[b]} ${title(loanType)} Loan:\n${lines.join('\n')}${more}`;
  },

  ProcessingFee: ({ loanType, bank }) => {
    if (!loanType) return askLoanType;
    const lines = banksFor(bank).map((b) => `${BANKS[b]}: ${show(DATA.loans[loanType][b].charges.processing_fee)}`);
    return `${title(loanType)} loan processing fee:\n${lines.join('\n')}\nGST is usually charged extra.`;
  },

  Prepayment: ({ loanType, bank }) => {
    if (!loanType) return askLoanType;
    const lines = banksFor(bank).map((b) => {
      const c = DATA.loans[loanType][b].charges;
      return `${BANKS[b]}: Part-payment: ${show(c.part_prepayment)}. Full closure: ${show(c.foreclosure)}.`;
    });
    return `${title(loanType)} loan prepayment / foreclosure:\n${lines.join('\n')}`;
  },

  LatePayment: ({ loanType, bank }) => {
    if (!loanType) return askLoanType;
    const lines = banksFor(bank).map((b) => {
      const c = DATA.loans[loanType][b].charges;
      return `${BANKS[b]}: Late payment: ${show(c.late_payment)}. EMI bounce: ${show(c.emi_bounce)}.`;
    });
    return `${title(loanType)} loan late payment charges:\n${lines.join('\n')}\nMissing EMIs also lowers your credit score.`;
  },

  Tenure: ({ loanType, bank }) => {
    if (!loanType) return askLoanType;
    const lines = banksFor(bank).map((b) => `${BANKS[b]}: ${show(DATA.loans[loanType][b].repayment.max_tenure)}`);
    return `${title(loanType)} loan maximum tenure:\n${lines.join('\n')}`;
  },

  Moratorium: ({ loanType, bank }) => {
    const lt = loanType || 'education';
    const lines = banksFor(bank).map((b) => `${BANKS[b]}: ${show(DATA.loans[lt][b].repayment.moratorium)}`);
    return `${title(lt)} loan moratorium (repayment holiday):\n${lines.join('\n')}`;
  },

  EMICalculator: ({ loanType, bank, amount, rate, tenureMonths }) => {
    if (!amount) return 'What loan amount do you need? (for example: 5 lakh)';
    if (!tenureMonths) return 'For how many years? (for example: 3 years)';
    let usedRate = rate;
    let note = '';
    if (!usedRate && loanType) {
      const b = bank || 'sbi';
      usedRate = DATA.loans[loanType][b].rates.min_rate;
      note = ` I used ${BANKS[b]}'s starting ${loanType} loan rate of ${usedRate}%.`;
    }
    if (!usedRate) return 'What interest rate should I use? (for example: 10.5%) Or tell me the loan type and bank, and I will use their starting rate.';
    const e = emi(amount, usedRate, tenureMonths);
    const total = e * tenureMonths;
    return `For ${rupees(amount)} at ${usedRate}% for ${tenureMonths} months:\nEMI: about ${rupees(e)} per month\nTotal payable: ${rupees(total)}\nTotal interest: ${rupees(total - amount)}.${note}\nThe processing fee and GST are not included.`;
  },

  Eligibility: (p) => {
    const { loanType, bank } = p;
    if (!loanType) return askLoanType;
    if (loanType !== 'education' && !p.employment) return 'Are you salaried or self-employed?';
    if (loanType !== 'education' && p.employment === 'student')
      return `A ${loanType} loan needs a regular income, so students usually apply with an earning parent as the main applicant. If you need money for your studies, ask me about an Education Loan.`;
    if (p.age === null || isNaN(p.age)) return 'What is your age?';
    if (loanType !== 'education' && !p.income) return 'What is your monthly income (take-home)?';

    const results = banksFor(bank).map((b) => {
      const loan = DATA.loans[loanType][b];
      const type = loanType === 'education' ? 'student' : p.employment;
      const rule = loan.rules[type];
      if (rule === 'not_offered') return `${BANKS[b]}: This loan is not offered to ${type.replace('_', '-')} applicants.`;
      if (!rule) return `${BANKS[b]}: I don't have exact rules for this. Bank's criteria: ${show(loan.eligibility.who_can_apply)}.`;

      const problems = [];
      if (rule.min_age && p.age < rule.min_age) problems.push(`minimum age is ${rule.min_age}`);
      if (rule.max_age && p.age > rule.max_age) problems.push(`maximum age is ${rule.max_age}`);
      if (rule.min_monthly_income && p.income < rule.min_monthly_income)
        problems.push(`minimum income is about ${rupees(rule.min_monthly_income)}/month`);
      if (rule.min_credit_score && p.creditScore && p.creditScore < rule.min_credit_score)
        problems.push(`credit score of ${rule.min_credit_score}+ is preferred`);
      if (p.income && p.existingEmi && p.existingEmi / p.income > rule.max_emi_ratio)
        problems.push(`your current EMIs are already over ${Math.round(rule.max_emi_ratio * 100)}% of your income`);

      if (problems.length) return `${BANKS[b]}: You may NOT meet the criteria (${problems.join('; ')}).`;
      let extra = '';
      if (p.income && loanType !== 'education') {
        const room = p.income * rule.max_emi_ratio - (p.existingEmi || 0);
        if (room > 0) extra = ` You could afford a new EMI of up to about ${rupees(room)}/month.`;
      }
      if (loanType === 'education') extra = ` A parent/guardian co-borrower is needed. ${show(loan.eligibility.max_emi_loan_limit)}`;
      return `${BANKS[b]}: You MAY be eligible.${extra}`;
    });
    return `${title(loanType)} loan eligibility check:\n${results.join('\n')}\n${DISCLAIMER}`;
  },
};

// ---------- the Cloud Function ----------
exports.dialogflowWebhook = (req, res) => {
  try {
    const body = req.body || {};
    const p = getParams(body);
    const handler = handlers[p.intent];
    const text = handler
      ? handler(p)
      : 'Sorry, I can help with loan rates, eligibility, documents, charges, repayment and EMI. What would you like to know?';

    // Remember loan type and bank for the next 5 messages, so "what documents?" works after a rate question.
    const outputContexts = [];
    if (body.session && (p.loanType || p.bank)) {
      outputContexts.push({
        name: `${body.session}/contexts/${CTX}`,
        lifespanCount: 5,
        parameters: { loan_type: p.loanType || '', bank: p.bank || '' },
      });
    }
    res.json({ fulfillmentText: text, outputContexts });
  } catch (err) {
    console.error(err);
    res.json({ fulfillmentText: 'Sorry, something went wrong. Please try again.' });
  }
};

// Exported for local testing
exports._internal = { handlers, getParams, emi, parseAmount };
