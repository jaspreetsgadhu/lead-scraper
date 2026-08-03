const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

loadEnvFile(path.join(__dirname, '.env'));

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SERPAPI_KEY = process.env.SERPAPI_KEY || '';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

let lastResults = []; // in-memory store for CSV export of the most recent run

function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal, redirect: 'follow' })
    .finally(() => clearTimeout(timer));
}

function extractUrls(html) {
  const regex = /https?:\/\/[^\/\s"'>]+/g;
  const matches = html.match(regex) || [];
  return [...new Set(matches)];
}

function extractEmails(html) {
  const regex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.(?!jpeg|jpg|png|gif|webp|svg)[a-zA-Z]{2,}/g;
  const matches = html.match(regex) || [];
  return [...new Set(matches)];
}

function extractPhones(html) {
  // matches common formats: (123) 456-7890, 123-456-7890, +1 123 456 7890, 123.456.7890
  const regex = /(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
  const matches = html.match(regex) || [];
  const cleaned = matches
    .map(p => p.trim())
    .filter(p => p.replace(/\D/g, '').length >= 10 && p.replace(/\D/g, '').length <= 12);
  return [...new Set(cleaned)];
}

function normalizePhone(phone) {
  if (!phone) return null;
  return phone.trim();
}

function isJunkDomain(url) {
  const lower = url.toLowerCase();
  return ['google', 'gstatic', 'schema.org', 'w3.org', 'ggpht', 'googleusercontent'].some(d => lower.includes(d));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function findWebsitesViaSerpApi(query, location, maxSites) {
  const term = location ? `${query} in ${location}` : query;
  const url = new URL('https://serpapi.com/search.json');
  url.searchParams.set('engine', 'google_maps');
  url.searchParams.set('q', term);
  url.searchParams.set('type', 'search');
  url.searchParams.set('api_key', SERPAPI_KEY);

  const res = await fetchWithTimeout(url.toString(), {}, 15000);
  const data = await res.json();
  if (data.error) throw new Error(`SerpApi error: ${data.error}`);

  const localResults = data.local_results || [];
  const businesses = localResults
    .filter(r => r.website && !isJunkDomain(r.website))
    .map(r => ({ website: r.website, name: r.title || '', phone: normalizePhone(r.phone) }));

  const seen = new Set();
  const deduped = [];
  for (const b of businesses) {
    if (!seen.has(b.website)) {
      seen.add(b.website);
      deduped.push(b);
    }
  }
  return deduped.slice(0, maxSites);
}

async function findWebsitesViaRawScrape(query, location, maxSites) {
  const term = location ? `${query} ${location}` : query;
  const mapsUrl = `https://www.google.com/maps/search/${encodeURIComponent(term)}`;
  const res = await fetchWithTimeout(mapsUrl, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }
  }, 15000);
  const html = await res.text();
  const allUrls = extractUrls(html);
  const websites = allUrls.filter(u => !isJunkDomain(u)).slice(0, maxSites);
  return websites.map(website => ({ website, name: '', phone: null }));
}

async function runScrape({ query, location, limit }) {
  const maxSites = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50);

  const usingSerpApi = Boolean(SERPAPI_KEY);
  const businesses = usingSerpApi
    ? await findWebsitesViaSerpApi(query, location, maxSites)
    : await findWebsitesViaRawScrape(query, location, maxSites);

  const results = [];
  for (const business of businesses) {
    let emails = [];
    let pagePhones = [];
    let error = null;
    try {
      const res = await fetchWithTimeout(business.website, { headers: { 'User-Agent': UA } }, 8000);
      const html = await res.text();
      emails = extractEmails(html);
      pagePhones = extractPhones(html);
    } catch (err) {
      error = err.message;
    }
    // prefer the phone number SerpApi already has for this business listing;
    // fall back to whatever we regex-matched on the site itself
    const phone = business.phone || pagePhones[0] || null;
    if (emails.length > 0 || phone) {
      results.push({ website: business.website, name: business.name, emails, phone });
    } else if (error) {
      results.push({ website: business.website, name: business.name, emails: [], phone: null, error });
    }
    await sleep(700); // throttle to avoid rate limiting / IP blocks
  }

  const leads = results.filter(r => r.emails.length > 0 || r.phone);

  return {
    query: term_display(query, location),
    sitesScraped: businesses.length,
    sitesWithNoContact: results.filter(r => r.emails.length === 0 && !r.phone).length,
    leads,
    usingSerpApi
  };
}

function term_display(query, location) {
  return location ? `${query} ${location}` : query;
}

function csvEscape(val) {
  return `"${String(val || '').replace(/"/g, '""')}"`;
}

function toCsv(leads) {
  const header = 'name,website,phone,emails';
  const lines = leads.map(r =>
    [csvEscape(r.name), csvEscape(r.website), csvEscape(r.phone), csvEscape(r.emails.join('; '))].join(',')
  );
  return [header, ...lines].join('\n');
}

function serveStatic(req, res) {
  let filePath = req.url === '/' ? '/index.html' : req.url;
  filePath = path.join(PUBLIC_DIR, decodeURIComponent(filePath.split('?')[0]));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(filePath);
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ serpApiConfigured: Boolean(SERPAPI_KEY) }));
  }

  if (req.method === 'POST' && req.url === '/api/scrape') {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', async () => {
      try {
        const { query, location, limit } = JSON.parse(body || '{}');
        if (!query || !query.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Search term is required, e.g. "dentists"' }));
        }
        const result = await runScrape({ query: query.trim(), location: (location || '').trim(), limit });
        lastResults = result.leads;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/api/export') {
    const csv = toCsv(lastResults);
    res.writeHead(200, {
      'Content-Type': 'text/csv',
      'Content-Disposition': 'attachment; filename="leads.csv"'
    });
    return res.end(csv);
  }

  return serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Lead Scraper mini app running at http://localhost:${PORT}`);
});
