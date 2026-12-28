// Architecture diagrams with known content, drawn in ten common looks.
// Look and graph are independent: every graph exists in every look. Set "a"
// is for working on the recognition, set "b" for checking that a change also
// helps diagrams it was not made for.
//
// id|label|sub|col|row|kind   from>to|label|route   (route: h, v, hv, vh; ways > <> -)
export const GRAPHS = {
  a: {
    shop: { title: 'Web Shop', nodes: ['cust|Customer||0|1|user', 'web|Web App|React|1|0|box', 'app|Mobile App|iOS, Android|1|2|box', 'gw|API Gateway|Kong|2|1|box', 'cat|Catalog Service|Java|3|0|box', 'ord|Order Service|Java|3|1|box', 'pay|Payment Service|Go|3|2|box', 'cdb|Catalog DB|PostgreSQL|4|0|db', 'odb|Order DB|PostgreSQL|4|1|db', 'psp|Payment Provider|External|4|2|ext'],
      edges: ['cust>web|uses', 'cust>app|uses', 'web>gw|HTTPS', 'app>gw|HTTPS', 'gw>cat|', 'gw>ord|REST', 'gw>pay|', 'cat>cdb|reads', 'ord>odb|writes', 'pay>psp|charge', 'ord>pay||v'], groups: ['be|Backend|2|0|4|1', 'ch|Channels|1|0|1|2'] },
    cicd: { title: 'CI/CD Pipeline', nodes: ['dev|Developer||0|0|user', 'repo|Git Repository|main|1|0|box', 'build|Build Server|Jenkins|2|0|box', 'test|Tests OK?||3|0|dec', 'reg|Artifact Registry|Harbor|3|1|db', 'stag|Staging|Kubernetes|2|1|box', 'appr|Approved?||2|2|dec', 'prod|Production|Kubernetes|3|2|box', 'mon|Monitoring|Grafana|4|2|box', 'tick|Bug Ticket|Jira|1|1|box'],
      edges: ['dev>repo|push', 'repo>build|webhook', 'build>test|', 'test>reg|Yes|v', 'reg>stag|deploy', 'stag>appr||v', 'appr>prod|Yes', 'prod<>mon|metrics', 'stag>tick|No', 'tick>repo|fix|v'], groups: ['rt|Runtime|2|1|3|2'] },
    data: { title: 'Data Platform', nodes: ['crm|CRM System|SAP|0|0|ext', 'erp|ERP System|SAP|0|1|ext', 'sens|Sensor Data|MQTT|0|2|ext', 'ing|Ingestion|Kafka|1|1|queue', 'raw|Raw Zone|S3|2|0|db', 'cur|Curated Zone|Parquet|2|2|db', 'spark|Transformation|Spark|2|1|box', 'dwh|Data Warehouse|Snowflake|3|1|db', 'bi|Reporting|Power BI|4|0|box', 'ml|ML Models|Python|4|2|box', 'cata|Data Catalog|Metadata|3|2|box'],
      edges: ['crm>ing|batch', 'erp>ing|batch', 'sens>ing|stream', 'ing>raw|', 'raw>spark||v', 'spark>cur||v', 'spark>dwh|load', 'dwh>bi|SQL', 'dwh>ml|features', 'cur-cata|'], groups: ['src|Sources|0|0|0|2', 'lake|Data Lake|2|0|2|2'] },
    iot: { title: 'IoT Platform', nodes: ['dev1|Device A|Sensor|0|0|box', 'dev2|Device B|Sensor|0|1|box', 'dev3|Device C|Actuator|0|2|box', 'edge|Edge Gateway|Linux|1|1|box', 'net|Internet||2|1|cloud', 'hub|IoT Hub|MQTT|3|1|queue', 'rule|Rule Engine|Node.js|3|0|box', 'ts|Time Series DB|Influx|4|1|db', 'dash|Dashboard|Grafana|4|0|box', 'ops|Operator||4|2|user', 'ota|Update Service|OTA|3|2|box'],
      edges: ['dev1>edge|', 'dev2>edge|Zigbee', 'dev3<>edge|', 'edge<>net|TLS', 'net<>hub|MQTT', 'hub>rule||v', 'hub>ts|store', 'rule>dash|alerts', 'ops>ota|starts', 'ota>hub||v'], groups: ['fac|Factory|0|0|1|2', 'cl|Cloud|3|0|4|1'] },
  },
  b: {
    pay: { title: 'Payment Clearing', nodes: ['cli|Client||0|0|user', 'bank|Online Banking|Angular|1|0|box', 'auth|Authorization|OAuth|1|1|box', 'core|Core Banking|COBOL|2|0|box', 'lim|Limit reached?||2|1|dec', 'clr|Clearing Service|Kotlin|3|1|box', 'led|Ledger|Oracle|3|0|db', 'swift|SWIFT Network||4|1|cloud', 'arch|Archive|Tape|4|0|db', 'risk|Risk Engine|Python|2|2|box', 'rep|Reporting|Regulator|3|2|ext'],
      edges: ['cli>bank|login', 'bank>core|transfer', 'bank>auth||v', 'core>led|book', 'core>lim||v', 'lim>clr|No', 'lim>risk|Yes|v', 'clr<>swift|MT103', 'led>arch|nightly', 'risk>rep|reports'], groups: ['int|Internal Systems|2|0|3|2'] },
    sso: { title: 'Single Sign-on', nodes: ['emp|Employee||0|1|user', 'br|Browser|Edge|1|1|box', 'idp|Identity Provider|Keycloak|2|0|box', 'dir|User Directory|LDAP|3|0|db', 'mfa|MFA Service|TOTP|2|1|box', 'hr|HR Portal|Java|2|2|box', 'wiki|Company Wiki|PHP|3|2|box', 'pol|Policy Store|OPA|3|1|db', 'aud|Audit Log|Elastic|4|1|db', 'sec|Security Team||4|0|user'],
      edges: ['emp>br|opens', 'br>idp|OIDC', 'br>hr|SAML', 'idp>dir|LDAP', 'idp>mfa||v', 'hr-wiki|', 'mfa>pol|check', 'pol>aud|events', 'sec>aud||v', 'wiki>pol||v'], groups: ['sec1|Security Zone|2|0|3|1', 'apps|Applications|2|2|3|2'] },
    claim: { title: 'Claims Process', nodes: ['ins|Policyholder||0|0|user', 'form|Claim Form|Web|1|0|box', 'chk|Complete?||2|0|dec', 'ask|Request Documents|Letter|2|1|box', 'ass|Assessment|Expert|3|0|box', 'dec|Covered?||3|1|dec', 'rej|Rejection|Letter|2|2|box', 'payo|Payout|SEPA|4|1|box', 'fil|Claims File|DMS|4|0|db', 'fraud|Fraud Check|AI Model|3|2|box', 'mail|Mail Service|SMTP|1|2|queue'],
      edges: ['ins>form|fills', 'form>chk|', 'chk>ass|Yes', 'chk>ask|No|v', 'ass>dec||v', 'ass>fil|stores', 'dec>payo|Yes', 'dec>fraud|No|v', 'fraud>rej|', 'rej>mail|sends', 'ask>form||hv'], groups: ['cl2|Claims Department|2|0|3|2'] },
    obs: { title: 'Observability', nodes: ['svc1|Service A|Go|0|0|box', 'svc2|Service B|Java|0|1|box', 'svc3|Service C|Rust|0|2|box', 'col|Collector|OpenTelemetry|1|1|box', 'q|Message Queue|Kafka|2|1|queue', 'log|Log Storage|Loki|3|0|db', 'met|Metrics Store|Prometheus|3|1|db', 'tr|Trace Storage|Tempo|3|2|db', 'gra|Dashboards|Grafana|4|1|box', 'al|Alerting|PagerDuty|4|0|ext', 'eng|On-call Engineer||4|2|user'],
      edges: ['svc1>col|logs', 'svc2>col|metrics', 'svc3>col|traces', 'col>q|OTLP', 'q>log|', 'q>met|', 'q>tr|', 'met>gra|PromQL', 'gra>al||v', 'eng<>gra||v'], groups: ['st|Storage|3|0|3|2', 'wl|Workloads|0|0|0|2'] },
  },
};

export const LOOKS = {
  mermaid: { font: '"Trebuchet MS",Verdana,sans-serif', fs: 16, w: 170, h: 62, gx: 120, gy: 70, route: 'curve', line: '#333333', lw: 1.6, head: 'tri', fill: '#ECECFF', stroke: '#9370DB', text: '#333', chip: '#E8E8E8', group: { fill: '#ffffde', stroke: '#aaaa33', at: 'mid' }, sub: false },
  aws: { font: 'Arial', fs: 12, w: 52, h: 52, gx: 150, gy: 88, route: 'ortho', line: '#545B64', lw: 1.25, head: 'open', icon: true, group: { fill: 'none', stroke: '#1E8900', badge: true }, cap: true },
  plantuml: { font: 'Helvetica,Arial', fs: 14, w: 150, h: 58, gx: 130, gy: 80, route: 'curve', line: '#A80036', lw: 1, head: 'sharp', fill: '#FEFECE', stroke: '#A80036', text: '#000', shadow: true, comp: true, group: { fill: '#fff', stroke: '#000', tab: true, sw: 1.5 } },
  sketch: { font: '"Chalkboard SE","Bradley Hand","Comic Sans MS"', fs: 17, w: 170, h: 70, gx: 120, gy: 76, route: 'straight', line: '#1e1e1e', lw: 1.7, head: 'open', fills: ['#a5d8ff', '#b2f2bb', '#ffec99', '#ffc9c9'], stroke: '#1e1e1e', text: '#1e1e1e', rough: true, group: { fill: 'none', stroke: '#868e96', dash: '8 7' } },
  visio: { font: 'Calibri,Arial', fs: 13, w: 150, h: 60, gx: 130, gy: 74, route: 'ortho', line: '#4672C4', lw: 1, head: 'small', fill: '#5B9BD5', stroke: '#41719C', text: '#fff', group: { fill: '#F2F2F2', stroke: '#7F7F7F', strip: true } },
  slide: { font: 'Arial', fs: 15, w: 170, h: 72, gx: 120, gy: 70, route: 'ortho', line: '#7F7F7F', lw: 4, head: 'tri', fills: ['#1F4E79', '#2E75B6', '#548235', '#C55A11'], stroke: 'none', text: '#fff', shadow: true, gradient: true, num: true, group: { fill: '#EAF1F8', stroke: 'none' }, title: true },
  drawio: { font: 'Helvetica,Arial', fs: 12, w: 130, h: 60, gx: 120, gy: 66, route: 'ortho', round: 10, line: '#000', lw: 1, head: 'classic', palette: true, text: '#000', shared: true, plainLabel: true, group: { fill: 'none', stroke: '#666', dash: '3 3' } },
  cards: { font: 'Arial,sans-serif', fs: 13, w: 190, h: 58, gx: 110, gy: 60, route: 'curve', line: '#94A3B8', lw: 1.5, head: 'tri', fill: '#fff', stroke: '#CBD5E1', text: '#0F172A', card: true, shadow: true, bg: '#F8FAFC', group: { fill: '#EEF2FF', stroke: '#C7D2FE' } },
  c4: { font: 'Arial', fs: 13, w: 170, h: 84, gx: 140, gy: 84, route: 'straight', line: '#707070', lw: 1.3, dash: '6 5', head: 'tri', fill: '#438DD5', stroke: '#3C7FC0', text: '#fff', bracket: true, group: { fill: 'none', stroke: '#444', dash: '8 6', bottom: true } },
  dark: { font: 'Menlo,Consolas,monospace', fs: 12, w: 160, h: 58, gx: 126, gy: 70, route: 'ortho', round: 6, line: '#8B949E', lw: 1.3, head: 'tri', fill: '#161B22', stroke: '#58A6FF', text: '#E6EDF3', bg: '#0D1117', group: { fill: 'none', stroke: '#30363D' }, hop: true },
};

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const PAL = [['#dae8fc', '#6c8ebf'], ['#d5e8d4', '#82b366'], ['#ffe6cc', '#d79b00'], ['#fff2cc', '#d6b656'], ['#f8cecc', '#b85450'], ['#e1d5e7', '#9673a6']];
const ICON = ['#ED7100', '#8C4FFF', '#3B48CC', '#E7157B', '#7AA116', '#01A88D'];
const GLYPH = [
  'M12 14h28v10H12zM12 29h28v10H12zM16 19h4M16 34h4', 'M26 10l14 8v16l-14 8-14-8V18zM12 18l14 8 14-8M26 26v16', 'M13 38l10-24h5l11 24h-6l-7-16-7 16z',
  'M14 16c0-6 24-6 24 0v20c0 6-24 6-24 0zM14 16c0 6 24 6 24 0', 'M15 26a11 11 0 1 0 22 0 11 11 0 1 0-22 0M26 15v22M15 26h22', 'M12 20h10v10H12zM30 12h10v10H30zM30 30h10v10H30zM22 25h4V17h4M26 25v10h4',
];

/** Draw a graph in a look. Returns { w, h, svg, truth } with the known content. */
export function build(look, graph, seed) {
  const L = LOOKS[look], out = [], over = [], truth = { nodes: {}, frames: {}, edges: [], texts: [] };
  let q = seed * 7919 + 13; const rnd = () => (q = (q * 16807) % 2147483647) / 2147483647;
  const ox = 70, oy = L.title ? 120 : 78, X = c => ox + c * (L.w + L.gx), Y = r => oy + r * (L.h + L.gy);
  const text = (s, x, y, o = {}) => { const fs = o.fs || L.fs, lines = String(s).split('\n'); return lines.map((t, i) => `<text x="${x}" y="${(y + (i - (lines.length - 1) / 2) * fs * 1.2 + fs * 0.35).toFixed(1)}" font-size="${fs}" text-anchor="${o.a || 'middle'}" fill="${o.c || L.text || '#222'}" ${o.b ? 'font-weight="bold"' : ''} ${o.i ? 'font-style="italic"' : ''}>${esc(t)}</text>`).join(''); };
  const wide = (s, fs) => s.length * fs * (look === 'dark' ? 0.61 : 0.53);
  const wob = (pts, amp = 1.3) => { let d = ''; for (let k = 0; k < 2; k++) for (let i = 0; i + 1 < pts.length; i++) { const [a, b] = [pts[i], pts[i + 1]], j = () => (rnd() - 0.5) * 2 * amp, mx = (a[0] + b[0]) / 2 + j() * 1.6, my = (a[1] + b[1]) / 2 + j() * 1.6; d += `M${a[0] + j()} ${a[1] + j()}Q${mx} ${my} ${b[0] + j()} ${b[1] + j()}`; } return d; };
  const nodes = graph.nodes.map((s, k) => { const [id, label, sub, c, r, kind] = s.split('|'); return { id, label, sub, c: +c, r: +r, kind, k, x: X(+c), y: Y(+r), w: L.w, h: L.h }; });
  const byId = Object.fromEntries(nodes.map(o => [o.id, o]));
  for (const o of nodes) {
    if (L.icon) continue;
    if (o.kind === 'dec') { o.h = L.h + 22; o.y -= 11; }
    if (o.kind === 'user' && !L.card && look !== 'slide' && look !== 'visio' && look !== 'c4') { o.person = true; const w = 34; o.x += (o.w - w) / 2; o.w = w; o.h = 52; o.y += (L.h - 70) / 2; }
  }
  const W = X(Math.max(...nodes.map(o => o.c))) + L.w + 70, H = Y(Math.max(...nodes.map(o => o.r))) + L.h + (L.cap ? 90 : 74);
  // groups
  for (const g of graph.groups) {
    const [id, label, c0, r0, c1, r1] = g.split('|'), G = L.group, pad = L.icon ? 44 : 24, top = L.icon ? 34 : 34;
    const b = [X(+c0) - pad, Y(+r0) - top, X(+c1) + L.w + pad, Y(+r1) + L.h + (L.cap ? 42 : G.bottom ? 34 : 20)], w = b[2] - b[0], h = b[3] - b[1];
    truth.frames[id] = b; truth.texts.push(label);
    if (L.rough) out.push(`<path d="${wob([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]).split('M').slice(0, 5).join('M')}" fill="none" stroke="${G.stroke}" stroke-width="1.5" stroke-dasharray="${G.dash}"/>`);
    else out.push(`<rect x="${b[0]}" y="${b[1]}" width="${w}" height="${h}" fill="${G.fill}" stroke="${G.stroke}" stroke-width="${G.sw || 1.2}" ${G.dash ? `stroke-dasharray="${G.dash}"` : ''} rx="${look === 'cards' ? 10 : 0}"/>`);
    if (G.badge) out.push(`<rect x="${b[0]}" y="${b[1]}" width="24" height="24" fill="${G.stroke}"/><path d="M${b[0] + 6} ${b[1] + 15}a4 4 0 0 1 2-7 5 5 0 0 1 9 2 3 3 0 0 1 0 6h-9z" fill="none" stroke="#fff" stroke-width="1.4"/>` + text(label, b[0] + 31, b[1] + 13, { a: 'start', c: G.stroke }));
    else if (G.tab) { const tw = wide(label, 14) + 18; out.push(`<path d="M${b[0]} ${b[1] + 22}h${tw}l8 -8v-14" fill="none" stroke="#000" stroke-width="1.5"/>` + text(label, b[0] + 8, b[1] + 11, { a: 'start', b: 1, c: '#000' })); }
    else if (G.strip) out.push(`<rect x="${b[0]}" y="${b[1]}" width="${w}" height="20" fill="#D9D9D9" stroke="${G.stroke}"/>` + text(label, b[0] + w / 2, b[1] + 10, { c: '#333', b: 1 }));
    else if (G.bottom) out.push(text(label, b[0] + 8, b[3] - 15, { a: 'start', b: 1, c: '#444' }));
    else out.push(text(label, G.at === 'mid' ? b[0] + w / 2 : b[0] + 10, b[1] + 14, { a: G.at === 'mid' ? 'middle' : 'start', b: look !== 'mermaid', c: look === 'dark' ? '#8B949E' : '#444' }));
  }
  // edges: side and port per end, channels between columns and rows
  const edges = graph.edges.map((s, i) => { const [pair, label, route] = s.split('|'), m = /^(\w+?)(<>|>|-)(\w+)$/.exec(pair); return { i, from: byId[m[1]], to: byId[m[3]], way: m[2], label, route }; });
  const ends = {};
  for (const e of edges) {
    const dc = e.to.c - e.from.c, dr = e.to.r - e.from.r, R = e.route || (dc ? 'h' : 'v');
    e.s1 = R[0] === 'h' ? (dc >= 0 ? 'r' : 'l') : dr >= 0 ? 'b' : 't';
    e.s2 = R === 'hv' ? (dr >= 0 ? 't' : 'b') : R === 'vh' ? (dc >= 0 ? 'l' : 'r') : R === 'h' ? (dc >= 0 ? 'l' : 'r') : dr >= 0 ? 't' : 'b';
    (ends[e.from.id + e.s1] ||= []).push([e, 1, e.to]); (ends[e.to.id + e.s2] ||= []).push([e, 2, e.from]);
  }
  for (const [key, list] of Object.entries(ends)) {
    const side = key.at(-1), o = byId[key.slice(0, -1)], flat = side === 'l' || side === 'r', room = flat ? o.h : o.w;
    list.sort((a, b) => flat ? a[2].r - b[2].r : a[2].c - b[2].c);
    list.forEach(([e, k], i) => {
      const same = L.shared && list.every(z => z[1] === k), off = same || o.kind === 'dec' || L.route !== 'ortho' ? 0 : (i - (list.length - 1) / 2) * Math.min(18, room / (list.length + 1));
      const capDrop = side === 'b' && (L.cap || o.person) ? 24 : 0;
      e['p' + k] = side === 'l' ? [o.x, o.y + o.h / 2 + off] : side === 'r' ? [o.x + o.w, o.y + o.h / 2 + off] : side === 't' ? [o.x + o.w / 2 + off, o.y] : [o.x + o.w / 2 + off, o.y + o.h + capDrop];
    });
  }
  const gap = L.icon ? 5 : look === 'sketch' ? 6 : look === 'mermaid' ? 2 : 0, channel = {};
  const push = (p, s, d) => [p[0] + (s === 'r' ? d : s === 'l' ? -d : 0), p[1] + (s === 'b' ? d : s === 't' ? -d : 0)];
  for (const e of edges) {
    const a = push(e.p1, e.s1, gap), b = push(e.p2, e.s2, gap), flat = s => s === 'l' || s === 'r';
    let d, mid, tail, pts = [a, b];
    const hs = L.head === 'classic' ? 7 : L.lw > 3 ? 14 : 9;
    if (L.route === 'curve') {
      const t = Math.max(30, (Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1])) * 0.35), c1 = push(a, e.s1, t), c2 = push(b, e.s2, t);
      d = `M${a}C${c1} ${c2} ${b}`; mid = [(a[0] + 3 * c1[0] + 3 * c2[0] + b[0]) / 8, (a[1] + 3 * c1[1] + 3 * c2[1] + b[1]) / 8]; tail = [c1, c2];
    } else if (L.route === 'ortho') {
      if (flat(e.s1) && flat(e.s2) && Math.abs(a[1] - b[1]) > 0.5) {
        const key = 'x' + Math.min(e.from.c, e.to.c) + (L.shared ? e.from.id : ''), n = channel[key] = (channel[key] || 0) + 1;
        const mx = (a[0] + b[0]) / 2 + (L.shared ? 0 : [0, 16, -16, 32, -32][(n - 1) % 5]); pts = [a, [mx, a[1]], [mx, b[1]], b];
      } else if (!flat(e.s1) && !flat(e.s2) && Math.abs(a[0] - b[0]) > 0.5) { const my = (a[1] + b[1]) / 2; pts = [a, [a[0], my], [b[0], my], b]; }
      else if (flat(e.s1) !== flat(e.s2)) pts = [a, flat(e.s1) ? [b[0], a[1]] : [a[0], b[1]], b];
      d = `M${pts[0]}`; const rr = L.round || 0;
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i], nx = pts[i + 1];
        if (!nx || !rr) { d += `L${p}`; continue; }
        const u = (m, n, r) => { const l = Math.hypot(n[0] - m[0], n[1] - m[1]) || 1; r = Math.min(r, l / 2); return [m[0] + (n[0] - m[0]) * r / l, m[1] + (n[1] - m[1]) * r / l]; };
        d += `L${u(p, pts[i - 1], rr)}Q${p} ${u(p, nx, rr)}`;
      }
      const seg = pts.slice(1).map((p, i) => [Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]) + (i === pts.length - 2 ? 8 : 0), pts[i], p]).sort((x, y) => y[0] - x[0]);
      const h = seg.find(z => z[1][1] === z[2][1]) || seg[0]; mid = [(h[1][0] + h[2][0]) / 2, (h[1][1] + h[2][1]) / 2];
      tail = [pts[1], pts.at(-2)];
    } else { d = L.rough ? wob([a, b], 1.6) : `M${a}L${b}`; mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; tail = [b, a]; }
    e.pts = pts;
    const head = (tip, from) => {
      const l = Math.hypot(tip[0] - from[0], tip[1] - from[1]) || 1, u = [(tip[0] - from[0]) / l, (tip[1] - from[1]) / l], at = (k, s) => [tip[0] - u[0] * k - u[1] * s, tip[1] - u[1] * k + u[0] * s];
      if (L.head === 'open') return `<path d="M${at(L.rough ? 15 : 8, L.rough ? 7 : 5)}L${tip}L${at(L.rough ? 15 : 8, L.rough ? -7 : -5)}" fill="none" stroke="${L.line}" stroke-width="${L.lw}"/>`;
      if (L.head === 'classic' || L.head === 'sharp') return `<path d="M${tip}L${at(hs + 1, 4)}L${at(hs - 2, 0)}L${at(hs + 1, -4)}Z" fill="${L.line}" stroke="${L.line}"/>`;
      return `<path d="M${tip}L${at(L.head === 'small' ? 6 : hs, L.head === 'small' ? 2.5 : hs * 0.48)}L${at(L.head === 'small' ? 6 : hs, L.head === 'small' ? -2.5 : -hs * 0.48)}Z" fill="${L.line}"/>`;
    };
    if (L.hop) for (const o of edges) if (o.pts && o !== e) for (let i = 1; i < o.pts.length; i++) for (let j = 1; j < pts.length; j++) {
      const [p, r] = [o.pts[i - 1], o.pts[i]], [s, t] = [pts[j - 1], pts[j]];
      if (p[1] === r[1] && s[0] === t[0] && s[0] > Math.min(p[0], r[0]) + 9 && s[0] < Math.max(p[0], r[0]) - 9 && p[1] > Math.min(s[1], t[1]) + 9 && p[1] < Math.max(s[1], t[1]) - 9) over.push(`<rect x="${s[0] - 5}" y="${p[1] - 3}" width="10" height="6" fill="${L.bg}"/><path d="M${s[0] - 6} ${p[1]}a6 6 0 0 1 12 0M${s[0]} ${p[1] - 9}v18" fill="none" stroke="${L.line}" stroke-width="${L.lw}"/>`);
    }
    out.push(`<path d="${d}" fill="none" stroke="${L.line}" stroke-width="${L.lw}" ${L.dash ? `stroke-dasharray="${L.dash}"` : ''}/>`);
    if (e.way !== '-') out.push(head(b, tail[1]));
    if (e.way === '<>') out.push(head(a, tail[0]));
    truth.edges.push([e.from.id, e.to.id, e.way]);
    if (e.label) {
      const fs = L.fs - (look === 'mermaid' ? 0 : 1), w = wide(e.label, fs) + 8;
      truth.texts.push(e.label);
      if (L.plainLabel || L.cap || look === 'plantuml') { const vert = Math.abs(tail[1][0] - b[0]) < 1 && Math.abs(a[0] - b[0]) < 1; over.push(text(e.label, vert ? mid[0] + 6 : mid[0], vert ? mid[1] : mid[1] - fs * 0.75, { fs, a: vert ? 'start' : 'middle', c: L.icon ? '#232F3E' : '#000' })); }
      else over.push(`<rect x="${mid[0] - w / 2}" y="${mid[1] - fs * 0.65}" width="${w}" height="${fs * 1.3}" fill="${L.chip || L.bg || '#fff'}"/>` + text(e.label, mid[0], mid[1], { fs, c: look === 'dark' ? '#C9D1D9' : L.rough ? L.line : '#333' }));
    }
  }
  // nodes
  for (const o of nodes) {
    const [x, y, w, h] = [o.x, o.y, o.w, o.h], cx = x + w / 2, cy = y + h / 2;
    let fill = L.fills ? L.fills[o.c % L.fills.length] : L.palette ? PAL[o.k % 6][0] : L.fill, stroke = L.palette ? PAL[o.k % 6][1] : L.stroke, body = '';
    truth.nodes[o.id] = [x, y, x + w, y + h]; truth.texts.push(o.label);
    const at = `fill="${L.gradient ? `url(#g${o.c % 4})` : fill}" stroke="${stroke}" stroke-width="${L.rough ? 1.7 : 1.2}" ${L.shadow ? 'filter="url(#sh)"' : ''}`;
    if (L.icon) {
      if (o.kind === 'user') body = `<circle cx="${cx}" cy="${y + 14}" r="11" fill="none" stroke="#232F3E" stroke-width="2.4"/><path d="M${x + 5} ${y + 49}c0-26 42-26 42 0z" fill="none" stroke="#232F3E" stroke-width="2.4"/>`;
      else body = `<rect x="${x}" y="${y}" width="52" height="52" fill="${ICON[o.k % 6]}"/><path transform="translate(${x} ${y})" d="${GLYPH[o.k % 6]}" fill="none" stroke="#fff" stroke-width="2"/>`;
      out.push(body + text(o.label, cx, y + 62)); continue;
    }
    if (o.person) {
      out.push(`<g fill="${look === 'plantuml' ? L.fill : 'none'}" stroke="${L.palette ? '#000' : stroke}" stroke-width="1.6"><circle cx="${cx}" cy="${y + 9}" r="8"/><path d="M${cx} ${y + 17}v18M${x + 1} ${y + 23}h${w - 2}M${cx} ${y + 35}l-${w / 2 - 2} 16M${cx} ${y + 35}l${w / 2 - 2} 16" fill="none"/></g>` + text(o.label, cx, y + 63, { c: look === 'dark' ? L.text : undefined })); continue;
    }
    if (L.rough) {
      const P = o.kind === 'dec' ? [[cx, y], [x + w, cy], [cx, y + h], [x, cy], [cx, y]] : [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]];
      if (o.kind === 'db' || o.kind === 'cloud') body = `<ellipse cx="${cx}" cy="${cy}" rx="${w / 2}" ry="${h / 2}" ${at}/><ellipse cx="${cx + 1}" cy="${cy - 1}" rx="${w / 2 - 1}" ry="${h / 2}" fill="none" stroke="${stroke}" stroke-width="1.2"/>`;
      else body = `<path d="M${P.map(p => p.join(' ')).join('L')}Z" fill="${fill}"/><path d="${wob(P)}" fill="none" stroke="${stroke}" stroke-width="1.5"/>`;
    } else if (o.kind === 'dec' && !L.card) body = `<path d="M${cx} ${y}L${x + w} ${cy}L${cx} ${y + h}L${x} ${cy}Z" ${at}/>`;
    else if (o.kind === 'db' && !L.card) { const r = 8; body = `<path d="M${x} ${y + r}a${w / 2} ${r} 0 0 1 ${w} 0v${h - 2 * r}a${w / 2} ${r} 0 0 1 -${w} 0z" ${at}/><path d="M${x} ${y + r}a${w / 2} ${r} 0 0 0 ${w} 0" fill="none" stroke="${stroke === 'none' ? '#fff' : stroke}" stroke-width="1.2"/>`; }
    else if (o.kind === 'cloud' && !L.card) body = `<path d="M${x + w * 0.2} ${y + h}a${w * 0.17} ${h * 0.3} 0 0 1 ${-w * 0.02} ${-h * 0.58}a${w * 0.18} ${h * 0.3} 0 0 1 ${w * 0.3} ${-h * 0.24}a${w * 0.17} ${h * 0.28} 0 0 1 ${w * 0.3} ${h * 0.2}a${w * 0.15} ${h * 0.31} 0 0 1 ${w * 0.03} ${h * 0.62}z" ${at}/>`;
    else { const rx = o.kind === 'queue' && look !== 'c4' ? h / 2 : look === 'cards' ? 8 : ['c4', 'dark'].includes(look) ? 6 : look === 'drawio' && o.k % 2 ? 9 : 0; body = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" ${at}/>`; }
    out.push(body);
    if (L.comp && o.kind === 'box') out.push(`<path d="M${x + w - 20} ${y + 5}h13v10h-13zM${x + w - 23} ${y + 7}h6v2.5h-6zM${x + w - 23} ${y + 11}h6v2.5h-6z" fill="${L.fill}" stroke="${L.stroke}" stroke-width=".9"/>`);
    if (L.num) out.push(`<circle cx="${x + 4}" cy="${y + 4}" r="12" fill="#FFC000"/>` + text(o.k + 1, x + 4, y + 4, { fs: 12, b: 1, c: '#000' }));
    const showSub = o.sub && L.sub !== false && o.kind !== 'dec', dy = o.kind === 'db' && !L.card && !L.rough ? 5 : 0, sub = L.bracket ? `[${o.sub}]` : o.sub;
    if (showSub) truth.texts.push(o.sub);
    if (L.card) out.push(`<rect x="${x + 10}" y="${y + 13}" width="32" height="32" rx="7" fill="${ICON[o.k % 6]}"/><path transform="translate(${x + 11} ${y + 14}) scale(.58)" d="${GLYPH[o.k % 6]}" fill="none" stroke="#fff" stroke-width="3"/>` + text(o.label, x + 52, cy - (showSub ? 8 : 0), { a: 'start', b: 1 }) + (showSub ? text(o.sub, x + 52, cy + 10, { a: 'start', fs: 11, c: '#64748B' }) : ''));
    else out.push(text(o.label, cx, cy + dy - (showSub ? L.fs * 0.6 : 0), { b: L.bracket || L.num }) + (showSub ? text(sub, cx, cy + dy + L.fs * 0.7, { fs: L.fs - 2 }) : ''));
  }
  if (L.title) { out.push(text(graph.title, 40, 40, { a: 'start', fs: 28, b: 1, c: '#1F4E79' })); truth.texts.push(graph.title); }
  const grads = (L.fills || []).map((c, i) => `<linearGradient id="g${i}" x2="0" y2="1"><stop stop-color="${c}" stop-opacity=".82"/><stop offset="1" stop-color="${c}"/></linearGradient>`).join('');
  const defs = `<defs>${grads}<filter id="sh" x="-20%" y="-20%" width="150%" height="160%"><feDropShadow dx="${L.card ? 0 : 3}" dy="${L.card ? 1 : 3}" stdDeviation="${L.card ? 1.5 : 2}" flood-opacity="${L.card ? .15 : .35}"/></filter></defs>`;
  return { w: W, h: H, truth, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family='${L.font}'>${defs}<rect width="${W}" height="${H}" fill="${L.bg || '#fff'}"/>${out.join('')}${over.join('')}</svg>` };
}
