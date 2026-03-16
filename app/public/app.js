const tickerInput = document.getElementById('ticker');
const tickerList = document.getElementById('ticker-list');
const form = document.getElementById('stock-form');
const summaryEl = document.getElementById('summary');
const detailsEl = document.getElementById('details');
const svg = d3.select('#graph');

async function loadTickers() {
  const res = await fetch('/api/tickers');
  const data = await res.json();
  for (const t of data.tickers || []) {
    const opt = document.createElement('option');
    opt.value = t.ticker;
    opt.label = `${t.name} (${t.exchange})`;
    tickerList.appendChild(opt);
  }
}

function renderSummary(data) {
  const parents = data.relationships.filter(r => r.relationship === 'supplier' || r.relationship === 'mixed').length;
  const children = data.relationships.filter(r => r.relationship === 'customer' || r.relationship === 'mixed').length;
  summaryEl.innerHTML = `
    <h2>${data.main.ticker} — ${data.main.longName || data.main.name}</h2>
    <p>${data.main.summary || ''}</p>
    <p class="meta">Sector: ${data.main.sector} | Industry: ${data.main.industry} | Market cap: ${data.main.marketCap}</p>
    <p class="meta">Filing source: ${data.filingMeta.form} (${data.filingMeta.filingDate}). Parents(dependencies): ${parents}, Children(customers/contracts): ${children}.</p>
    <p class="meta">${data.filingMeta.note}</p>
  `;
}

function showDetails(node) {
  const evidence = (node.evidence || []).map(s => `<li>${s}</li>`).join('');
  detailsEl.innerHTML = `
    <h3>${node.ticker} — ${node.name}</h3>
    <p><strong>Relationship:</strong> ${node.relationship}</p>
    <p>${node.why || ''}</p>
    <p><strong>Evidence snippets:</strong></p>
    <ul>${evidence || '<li>No snippets captured</li>'}</ul>
  `;
}

function renderGraph(data) {
  svg.selectAll('*').remove();

  const centerNode = {
    id: data.main.ticker,
    ticker: data.main.ticker,
    name: data.main.name,
    relationship: 'main',
    why: 'Selected stock',
    evidence: [],
  };

  const nodes = [centerNode, ...data.relationships.map(r => ({ id: r.ticker, ...r }))];
  const links = data.relationships.map(r => ({
    source: r.relationship === 'supplier' ? r.ticker : data.main.ticker,
    target: r.relationship === 'supplier' ? data.main.ticker : r.ticker,
    relationship: r.relationship,
  }));

  const width = 1200;
  const height = 700;

  const simulation = d3.forceSimulation(nodes)
    .force('link', d3.forceLink(links).id(d => d.id).distance(d => d.relationship === 'mixed' ? 170 : 130))
    .force('charge', d3.forceManyBody().strength(-320))
    .force('center', d3.forceCenter(width / 2, height / 2));

  const link = svg.append('g')
    .selectAll('line')
    .data(links)
    .enter()
    .append('line')
    .attr('class', d => `link-${d.relationship === 'customer' ? 'downstream' : d.relationship === 'supplier' ? 'upstream' : 'mixed'}`)
    .attr('stroke-width', 2)
    .attr('opacity', 0.9);

  const node = svg.append('g')
    .selectAll('circle')
    .data(nodes)
    .enter()
    .append('circle')
    .attr('r', d => d.relationship === 'main' ? 26 : 14)
    .attr('class', d => `node-${d.relationship === 'customer' ? 'downstream' : d.relationship === 'supplier' ? 'upstream' : d.relationship === 'main' ? 'main' : 'mixed'}`)
    .call(d3.drag()
      .on('start', dragstarted)
      .on('drag', dragged)
      .on('end', dragended));

  node.on('click', (_, d) => showDetails(d));

  const labels = svg.append('g').selectAll('text')
    .data(nodes)
    .enter()
    .append('text')
    .text(d => d.ticker)
    .attr('fill', '#fff')
    .attr('font-size', d => d.relationship === 'main' ? 14 : 11)
    .attr('text-anchor', 'middle')
    .attr('dy', -18);

  simulation.on('tick', () => {
    link
      .attr('x1', d => d.source.x)
      .attr('y1', d => d.source.y)
      .attr('x2', d => d.target.x)
      .attr('y2', d => d.target.y);

    node
      .attr('cx', d => d.x)
      .attr('cy', d => d.y);

    labels
      .attr('x', d => d.x)
      .attr('y', d => d.y);
  });

  function dragstarted(event) {
    if (!event.active) simulation.alphaTarget(0.3).restart();
    event.subject.fx = event.subject.x;
    event.subject.fy = event.subject.y;
  }

  function dragged(event) {
    event.subject.fx = event.x;
    event.subject.fy = event.y;
  }

  function dragended(event) {
    if (!event.active) simulation.alphaTarget(0);
    event.subject.fx = null;
    event.subject.fy = null;
  }
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const ticker = tickerInput.value.trim().toUpperCase();
  if (!ticker) return;

  summaryEl.innerHTML = '<p>Analyzing live OSINT sources…</p>';
  detailsEl.innerHTML = '<h3>Node details</h3><p>Click a node after rendering.</p>';

  try {
    const res = await fetch(`/api/analyze?ticker=${encodeURIComponent(ticker)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Analysis failed');

    renderSummary(data);
    renderGraph(data);
  } catch (err) {
    summaryEl.innerHTML = `<p>Failed: ${err.message}</p>`;
  }
});

loadTickers().catch(() => {
  summaryEl.innerHTML = '<p>Unable to preload ticker list. You can still type a ticker manually.</p>';
});
