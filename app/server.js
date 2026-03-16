const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 4173;
const SEC_HEADERS = {
  'User-Agent': process.env.SEC_USER_AGENT || 'map-of-reddit-g/1.0 research@local.dev',
  'Accept': 'application/json,text/plain,*/*',
};

const publicDir = path.join(__dirname, 'public');
const sampleData = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample-data.json'), 'utf8'));
let companiesCache = null;

const supplierKeywords = ['supplier', 'supply', 'purchase from', 'procure', 'raw material', 'depend on', 'dependency'];
const customerKeywords = ['customer', 'client', 'sell to', 'sales to', 'revenue from', 'agreement with', 'contract with', 'distributor'];
const companySuffixes = ['inc', 'incorporated', 'corp', 'corporation', 'ltd', 'llc', 'plc', 'co', 'company', 'holdings', 'group'];

function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function normalizeName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter(token => !companySuffixes.includes(token))
    .join(' ')
    .trim();
}

function buildSampleCompanyMaps() {
  const nameToCompany = new Map();
  const tickerToCompany = new Map();
  for (const [ticker, item] of Object.entries(sampleData)) {
    const company = {
      cik: item.cik || '0000000000',
      name: item.name,
      ticker,
      exchange: item.exchange || 'N/A',
      normName: normalizeName(item.name),
      source: 'sample',
    };
    tickerToCompany.set(ticker, company);
    nameToCompany.set(company.normName, company);
  }
  return { tickerToCompany, nameToCompany, isFallback: true };
}

async function loadCompanies() {
  if (companiesCache) return companiesCache;
  try {
    const res = await fetchWithTimeout('https://www.sec.gov/files/company_tickers_exchange.json', { headers: SEC_HEADERS });
    if (!res.ok) throw new Error('SEC ticker map unavailable');
    const json = await res.json();

    const nameToCompany = new Map();
    const tickerToCompany = new Map();

    for (const row of json.data || []) {
      const [cik, name, ticker, exchange] = row;
      const company = {
        cik: String(cik).padStart(10, '0'),
        name,
        ticker: ticker.toUpperCase(),
        exchange,
        normName: normalizeName(name),
        source: 'sec',
      };
      tickerToCompany.set(company.ticker, company);
      if (company.normName) nameToCompany.set(company.normName, company);
    }

    companiesCache = { tickerToCompany, nameToCompany, isFallback: false };
  } catch (e) {
    companiesCache = buildSampleCompanyMaps();
  }

  return companiesCache;
}

async function loadQuoteSummary(ticker) {
  try {
    const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(ticker)}?modules=assetProfile,price`;
    const res = await fetchWithTimeout(url);
    if (!res.ok) throw new Error('quote fetch failed');
    const json = await res.json();
    const result = json?.quoteSummary?.result?.[0];
    if (!result) throw new Error('no quote result');
    return {
      longName: result?.price?.longName || result?.price?.shortName || ticker,
      summary: result?.assetProfile?.longBusinessSummary || 'No summary available from Yahoo profile.',
      sector: result?.assetProfile?.sector || 'Unknown',
      industry: result?.assetProfile?.industry || 'Unknown',
      website: result?.assetProfile?.website || null,
      marketCap: result?.price?.marketCap?.fmt || 'N/A',
      source: 'live',
    };
  } catch {
    const local = sampleData[ticker];
    return {
      longName: local?.name || ticker,
      summary: local?.summary || 'Live profile unavailable in this environment.',
      sector: local?.sector || 'Unknown',
      industry: local?.industry || 'Unknown',
      website: local?.website || null,
      marketCap: local?.marketCap || 'N/A',
      source: 'sample',
    };
  }
}

async function loadLatestFiling(cik) {
  const submissionsUrl = `https://data.sec.gov/submissions/CIK${cik}.json`;
  const res = await fetchWithTimeout(submissionsUrl, { headers: SEC_HEADERS });
  if (!res.ok) throw new Error(`SEC submissions unavailable (${res.status})`);
  const data = await res.json();

  const forms = data?.filings?.recent?.form || [];
  const accessions = data?.filings?.recent?.accessionNumber || [];
  const filingDates = data?.filings?.recent?.filingDate || [];

  let idx = forms.findIndex(f => f === '10-K' || f === '20-F');
  if (idx < 0) idx = forms.findIndex(f => f === '10-Q');
  if (idx < 0) throw new Error('No filing found');

  const accession = accessions[idx];
  const accessionNoDash = accession.replace(/-/g, '');
  const cikNoLeading = String(Number(cik));
  const filingTxtUrl = `https://www.sec.gov/Archives/edgar/data/${cikNoLeading}/${accessionNoDash}/${accession}.txt`;

  const filingRes = await fetchWithTimeout(filingTxtUrl, { headers: SEC_HEADERS });
  if (!filingRes.ok) throw new Error('Failed to load filing text');
  const filingText = await filingRes.text();

  return { filingDate: filingDates[idx], form: forms[idx], filingText };
}

function splitSentences(text) {
  return text.replace(/\r/g, ' ').replace(/\n+/g, ' ').split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(s => s.length > 50 && s.length < 600);
}
function extractEntityCandidates(sentence) {
  const candidates = new Set();
  const regex = /\b([A-Z][A-Za-z0-9&'\-]+(?:\s+[A-Z][A-Za-z0-9&'\-]+){0,4})\b/g;
  let m; while ((m = regex.exec(sentence))) { if (m[1].length >= 4) candidates.add(m[1].trim()); }
  return [...candidates];
}
function classify(sentence) {
  const lower = sentence.toLowerCase();
  const isSupplier = supplierKeywords.some(k => lower.includes(k));
  const isCustomer = customerKeywords.some(k => lower.includes(k));
  if (isSupplier && !isCustomer) return 'supplier';
  if (isCustomer && !isSupplier) return 'customer';
  if (isSupplier && isCustomer) return 'mixed';
  return null;
}

function buildRelations(mainCompany, filingText, companies) {
  const sentences = splitSentences(filingText).slice(0, 5000);
  const relMap = new Map();

  for (const sentence of sentences) {
    const relationType = classify(sentence);
    if (!relationType) continue;
    for (const entity of extractEntityCandidates(sentence)) {
      const other = companies.nameToCompany.get(normalizeName(entity));
      if (!other || other.ticker === mainCompany.ticker) continue;
      if (!relMap.has(other.ticker)) relMap.set(other.ticker, { ticker: other.ticker, name: other.name, relationship: relationType, evidence: [], why: '' });
      const rel = relMap.get(other.ticker);
      if (rel.relationship !== relationType) rel.relationship = 'mixed';
      if (rel.evidence.length < 3) rel.evidence.push(sentence);
    }
  }

  for (const rel of relMap.values()) {
    rel.why = rel.relationship === 'supplier'
      ? `${mainCompany.ticker} appears to rely on ${rel.ticker} for supply or operational inputs.`
      : rel.relationship === 'customer'
        ? `${rel.ticker} appears to buy from or contract with ${mainCompany.ticker}.`
        : `${mainCompany.ticker} and ${rel.ticker} show mixed supplier/customer signals.`;
  }

  return [...relMap.values()];
}

function sampleRelationships(ticker) {
  return (sampleData[ticker]?.relationships || []).map(r => ({ ...r }));
}

async function analyzeTicker(ticker) {
  const companies = await loadCompanies();
  const company = companies.tickerToCompany.get(ticker.toUpperCase());
  if (!company) throw new Error(`Ticker ${ticker} not found in available dataset.`);

  const summary = await loadQuoteSummary(company.ticker);

  try {
    if (companies.isFallback) throw new Error('fallback mode');
    const filing = await loadLatestFiling(company.cik);
    const relationships = buildRelations(company, filing.filingText, companies);
    return {
      main: { ticker: company.ticker, name: company.name, cik: company.cik, ...summary },
      filingMeta: { form: filing.form, filingDate: filing.filingDate, note: 'Heuristic extraction from SEC filings. Validate manually.' },
      relationships,
    };
  } catch {
    return {
      main: { ticker: company.ticker, name: company.name, cik: company.cik, ...summary },
      filingMeta: { form: 'N/A', filingDate: 'N/A', note: 'Live SEC access unavailable. Showing OSINT sample graph for demo tickers.' },
      relationships: sampleRelationships(company.ticker),
    };
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  const relPath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(publicDir, relPath);
  if (!filePath.startsWith(publicDir)) return res.writeHead(403).end('Forbidden');
  fs.readFile(filePath, (err, content) => {
    if (err) return res.writeHead(404).end('Not found');
    const type = ({ '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' })[path.extname(filePath)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    res.end(content);
  });
}

http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);

  if (reqUrl.pathname === '/api/tickers') {
    try {
      const { tickerToCompany } = await loadCompanies();
      const tickers = [...tickerToCompany.values()].map(c => ({ ticker: c.ticker, name: c.name, exchange: c.exchange })).slice(0, 5000);
      return sendJson(res, 200, { tickers });
    } catch (error) {
      return sendJson(res, 500, { error: error.message });
    }
  }

  if (reqUrl.pathname === '/api/analyze') {
    const ticker = (reqUrl.searchParams.get('ticker') || '').toUpperCase();
    if (!ticker) return sendJson(res, 400, { error: 'ticker query param is required' });
    try { return sendJson(res, 200, await analyzeTicker(ticker)); }
    catch (error) { return sendJson(res, 500, { error: error.message }); }
  }

  serveStatic(req, res, reqUrl.pathname);
}).listen(PORT, () => console.log(`Stock relationship mind-map server running at http://localhost:${PORT}`));
