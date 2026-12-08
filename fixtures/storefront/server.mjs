// Controlled storefront fixture for QA Workspace development mode and tests.
// It is NOT a real store. Known planted defects are listed in fixtures/README.md
// and asserted by tests/integration/runner.fixture.test.ts.
//
// Pass ?design=1 (or start with { design: true }) to render the "approved design"
// variant that the Figma fixture was generated from (no planted visual defects).
import http from 'node:http';

const PRODUCTS = [
  {
    handle: 'classic-tee', title: 'Classic Tee', price: 2000, image: 'tee',
    variants: [
      { id: 101, option: 'S', available: true },
      { id: 102, option: 'M', available: true },
      { id: 103, option: 'L', available: false },
    ],
  },
  {
    handle: 'canvas-tote', title: 'Canvas Tote', price: 3500, image: 'tote',
    variants: [{ id: 201, option: 'One size', available: true }],
  },
  {
    handle: 'wool-beanie', title: 'Wool Beanie', price: 1500, image: 'beanie',
    variants: [
      { id: 301, option: 'Grey', available: true },
      { id: 302, option: 'Navy', available: true },
    ],
  },
];

const COLORS = { tee: '#d9c7a7', tote: '#b9c6b0', beanie: '#9fb0c9' };
function svgImage(name, w = 600, h = 600) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="${COLORS[name] || '#ccc'}"/><text x="50%" y="50%" font-family="Arial" font-size="48" text-anchor="middle" fill="#333">${name}</text></svg>`;
}

const css = (design) => `
*{box-sizing:border-box}body{margin:0;font-family:Arial,Helvetica,sans-serif;color:#1d1d1f;background:#fff}
a{color:inherit}
.promo{background:#1d1d1f;color:#fff;text-align:center;padding:8px 12px;font-size:13px;${design ? '' : 'min-width:420px;'}}
header{position:relative;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px 32px;border-bottom:1px solid #e5e5e5}
.logo{font-weight:700;font-size:22px;text-decoration:none}
nav ul{display:flex;gap:24px;list-style:none;margin:0;padding:0}
nav a{text-decoration:none;font-size:15px}
.menu-toggle{display:none;background:none;border:1px solid #999;border-radius:6px;padding:8px 12px;font-size:14px}
.tools{display:flex;gap:12px;align-items:center}
.tools input{padding:8px 10px;border:1px solid #bbb;border-radius:6px;width:180px}
.tools button{padding:8px 12px;border:0;border-radius:6px;background:#1d1d1f;color:#fff}
main{max-width:1200px;margin:0 auto;padding:0 32px}
.hero{padding:72px 0 56px;text-align:center}
.hero h1{font-size:48px;line-height:56px;margin:0 0 16px}
.hero .subtitle{font-size:${design ? 18 : 16}px;line-height:28px;margin:0 0 32px;color:#444}
.btn{display:inline-block;background:${design ? '#2449ba' : '#3358c9'};color:#fff;text-decoration:none;padding:14px 28px;border-radius:8px;font-size:16px;font-weight:700;border:0;cursor:pointer}
.btn[disabled]{background:#9aa4bf;cursor:not-allowed}
.btn:focus-visible,a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #f5a623;outline-offset:2px}
.shipping-note{text-align:center;font-size:16px;margin:0 0 40px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;margin-bottom:48px}
.card{text-decoration:none;display:block}
.card img{width:100%;height:auto;aspect-ratio:1;display:block;border-radius:${design ? 12 : 8}px}
.card h3{font-size:17px;margin:12px 0 4px}
.price{font-weight:700}
.faq{max-width:720px;margin:0 auto 56px}
.faq h2{font-size:28px}
.faq button{display:block;width:100%;text-align:left;background:#f4f4f4;border:0;padding:16px;font-size:16px;margin-top:8px;cursor:pointer}
.faq .panel{padding:12px 16px}
footer{border-top:1px solid #e5e5e5;padding:32px;display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap}
footer ul{list-style:none;margin:0;padding:0;display:flex;gap:20px}
.pdp{display:grid;grid-template-columns:1fr 1fr;gap:48px;padding:48px 0}
.pdp img{width:100%;border-radius:8px}
.pdp h1{font-size:36px;margin:0 0 12px}
fieldset{border:0;padding:0;margin:24px 0}
.opts{display:flex;gap:8px}
.opts label{border:1px solid #999;border-radius:6px;padding:8px 14px;cursor:pointer}
.opts input{margin-right:6px}
.qty{width:72px;padding:8px;font-size:16px;margin-bottom:16px}
.status{min-height:24px;margin-top:12px}
.cart-table{width:100%;border-collapse:collapse;margin:24px 0}
.cart-table td,.cart-table th{border-bottom:1px solid #e5e5e5;padding:12px;text-align:left}
.error{color:#b00020}
.success{color:#0a7d32}
@media (max-width: 767px){
  header{padding:12px 16px}
  nav{display:none;position:absolute;top:100%;left:0;right:0;background:#fff;border-bottom:1px solid #ddd;padding:16px;z-index:5}
  nav.open{display:block}
  nav ul{flex-direction:column;gap:12px}
  .menu-toggle{display:inline-block}
  .tools input{width:110px}
  main{padding:0 16px}
  .hero h1{font-size:34px;line-height:40px}
  .grid{grid-template-columns:1fr 1fr;gap:12px}
  .pdp{grid-template-columns:1fr;gap:24px}
  footer{padding:24px 16px}
}
`;

const clientJs = `
(function(){
  var RATES={USD:{rate:1,symbol:'$'},CAD:{rate:1.35,symbol:'CA$'}};
  function cur(){try{return localStorage.getItem('fx-currency')||'USD'}catch(e){return 'USD'}}
  function money(c){var r=RATES[cur()];return r.symbol+(c*r.rate/100).toFixed(2)}
  function cart(){try{return JSON.parse(localStorage.getItem('fx-cart')||'[]')}catch(e){return []}}
  function save(c){localStorage.setItem('fx-cart',JSON.stringify(c));count()}
  function count(){var n=cart().reduce(function(a,l){return a+l.qty},0);document.querySelectorAll('[data-cart-count]').forEach(function(el){el.textContent=String(n)})}
  window.fx={money:money,cart:cart,save:save};
  document.querySelectorAll('[data-price]').forEach(function(el){el.textContent=money(+el.getAttribute('data-price'))});
  count();
  var cb=document.getElementById('cookie-banner');
  if(cb){try{if(!localStorage.getItem('fx-cookies'))cb.style.display='flex'}catch(e){cb.style.display='flex'}
    cb.querySelectorAll('[data-cookie]').forEach(function(b){b.addEventListener('click',function(){localStorage.setItem('fx-cookies',b.getAttribute('data-cookie'));cb.style.display='none'})})}
  var od=document.getElementById('odd-dismiss');if(od){od.addEventListener('click',function(){document.getElementById('odd-popup').remove()})}
  var sort=document.getElementById('sort');if(sort){sort.addEventListener('change',function(){var u=new URL(location.href);u.searchParams.set('sort_by',sort.value);location.href=u.toString()})}
  var odd=document.getElementById('odd-product');
  if(odd){var chosen=null;odd.querySelectorAll('[role=radio]').forEach(function(c){c.addEventListener('click',function(){odd.querySelectorAll('[role=radio]').forEach(function(x){x.setAttribute('aria-checked','false');x.style.outline=''});c.setAttribute('aria-checked','true');c.style.outline='2px solid #2449ba';chosen=c.getAttribute('data-size')})});
    document.getElementById('odd-add').addEventListener('click',function(){var m=document.getElementById('odd-msg');if(!chosen){m.textContent='Pick a size first.';return}var q=Math.max(1,parseInt(document.getElementById('odd-qty').value,10)||1);var c=cart();var id=400+['S','M','L'].indexOf(chosen);var ex=c.find(function(l){return l.id===id});if(ex)ex.qty+=q;else c.push({id:id,handle:'odd-socks',title:'Odd Socks',variant:chosen,price:900,qty:q});save(c);m.textContent='In your basket: Odd Socks ('+chosen+') x '+q})}
  var sel=document.getElementById('currency');
  if(sel){sel.value=cur();sel.addEventListener('change',function(){localStorage.setItem('fx-currency',sel.value);location.reload()})}
  var t=document.querySelector('.menu-toggle');var nav=document.getElementById('site-nav');
  if(t&&nav){t.addEventListener('click',function(){var o=nav.classList.toggle('open');t.setAttribute('aria-expanded',String(o))});
    document.addEventListener('keydown',function(e){if(e.key==='Escape'&&nav.classList.contains('open')){nav.classList.remove('open');t.setAttribute('aria-expanded','false');t.focus()}})}
  document.querySelectorAll('.faq button[data-works]').forEach(function(b){b.addEventListener('click',function(){var p=document.getElementById(b.getAttribute('aria-controls'));var o=b.getAttribute('aria-expanded')!=='true';b.setAttribute('aria-expanded',String(o));p.hidden=!o})});
  // Deliberately broken control: the Returns button has a handler that throws before toggling.
  document.querySelectorAll('.faq button[data-broken]').forEach(function(b){b.addEventListener('click',function(){var p=document.getElementById('missing-panel-id');p.hidden=false})});
  var form=document.getElementById('product-form');
  if(form){
    var btn=form.querySelector('[name=add]');var st=document.getElementById('status');
    function sync(){var v=form.querySelector('input[name=id]:checked');var ok=v&&v.getAttribute('data-available')==='true';btn.disabled=!ok;btn.textContent=ok?'Add to cart':'Sold out'}
    form.addEventListener('change',sync);sync();
    form.addEventListener('submit',function(e){e.preventDefault();var v=form.querySelector('input[name=id]:checked');if(!v||v.getAttribute('data-available')!=='true')return;
      var q=Math.max(1,parseInt(form.querySelector('[name=quantity]').value,10)||1);var c=cart();
      var ex=c.find(function(l){return l.id===+v.value});if(ex)ex.qty+=q;else c.push({id:+v.value,handle:form.getAttribute('data-handle'),title:form.getAttribute('data-title'),variant:v.getAttribute('data-option'),price:+form.getAttribute('data-unit-price'),qty:q});
      save(c);st.className='status success';st.textContent='Added to cart: '+form.getAttribute('data-title')+' ('+v.getAttribute('data-option')+') × '+q})}
  var cartRoot=document.getElementById('cart-root');
  if(cartRoot){
    var promo=null;
    function render(){var c=cart();var html='';
      if(!c.length){cartRoot.innerHTML='<p data-empty>Your cart is empty.</p><a class="btn" href="/collections/all">Continue shopping</a>';return}
      var sub=c.reduce(function(a,l){return a+l.price*l.qty},0);var disc=promo?Math.round(sub*0.1):0;var total=sub-disc;
      html+='<table class="cart-table"><thead><tr><th>Product</th><th>Variant</th><th>Quantity</th><th>Total</th><th></th></tr></thead><tbody>';
      c.forEach(function(l,i){html+='<tr data-line data-variant-id="'+l.id+'"><td data-line-title>'+l.title+'</td><td data-line-variant>Size: '+l.variant+'</td><td><label>Qty <input class="qty" type="number" min="0" data-line-qty="'+i+'" value="'+l.qty+'" aria-label="Quantity for '+l.title+'"></label></td><td data-line-total>'+money(l.price*l.qty)+'</td><td><button type="button" data-remove="'+i+'">Remove</button></td></tr>'});
      html+='</tbody></table>';
      var thr=5000;html+='<p data-threshold-message>'+(sub>=thr?'You have unlocked free shipping.':'You are '+money(thr-sub)+' away from free shipping.')+'</p>';
      html+='<form id="promo-form"><label for="promo">Discount code</label> <input id="promo" name="promo" autocomplete="off"> <button type="submit">Apply</button><p id="promo-msg" role="status"></p></form>';
      html+='<p>Subtotal: <span data-subtotal>'+money(sub)+'</span></p>'+(disc?'<p>Discount: <span data-discount>-'+money(disc)+'</span></p>':'')+'<p><strong>Total: <span data-total>'+money(total)+'</span></strong></p>';
      html+='<a class="btn" href="/checkout" data-checkout>Check out</a>';
      cartRoot.innerHTML=html;
      cartRoot.querySelectorAll('[data-line-qty]').forEach(function(inp){inp.addEventListener('change',function(){var c2=cart();var i=+inp.getAttribute('data-line-qty');var q=parseInt(inp.value,10)||0;if(q<=0)c2.splice(i,1);else c2[i].qty=q;save(c2);render()})});
      cartRoot.querySelectorAll('[data-remove]').forEach(function(b){b.addEventListener('click',function(){var c2=cart();c2.splice(+b.getAttribute('data-remove'),1);save(c2);render()})});
      document.getElementById('promo-form').addEventListener('submit',function(e){e.preventDefault();var code=document.getElementById('promo').value.trim().toUpperCase();var m=document.getElementById('promo-msg');
        if(code==='SAVE10'){promo=code;render();var m2=document.getElementById('promo-msg');m2.className='success';m2.textContent='Code SAVE10 applied.'}else{m.className='error';m.textContent='Enter a valid discount code.'}});
    }
    render();
  }
})();`;

const COOKIE_BANNER = `<div id="cookie-banner" role="dialog" aria-label="Cookie preferences" style="position:fixed;inset:0;background:rgba(0,0,0,.45);display:none;align-items:flex-end;z-index:50">
<div style="background:#fff;width:100%;padding:20px;display:flex;gap:12px;align-items:center;flex-wrap:wrap"><p style="margin:0;flex:1">We use cookies to improve your experience.</p>
<button type="button" data-cookie="reject">Reject non-essential</button><button type="button" data-cookie="accept">Accept all</button></div></div>`;
// Deliberately unusual pop-up (no dialog role, no close label): the robot cannot dismiss it; Claude can.
const ODD_POPUP = `<div id="odd-popup" style="position:fixed;inset:0;background:rgba(20,20,20,.6);z-index:60;display:flex;align-items:center;justify-content:center">
<div style="background:#fff;padding:28px;border-radius:12px;max-width:360px;text-align:center"><p>Join the lookbook club for early access!</p><span id="odd-dismiss" tabindex="0" style="cursor:pointer;text-decoration:underline">Maybe later</span></div></div>`;

function layout({ title, body, design, extra }) {
  const shippingCopy = design ? 'Free shipping on orders over $50' : 'Free shiping on orders over $50';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Fixture Goods</title><style>${css(design)}</style></head><body>
<div class="promo" data-qa="promo-strip">${shippingCopy}. Limited-time offer on all essentials.</div>
<header>
  <a class="logo" href="/">Fixture Goods</a>
  <button class="menu-toggle" type="button" aria-expanded="false" aria-controls="site-nav">Menu</button>
  <nav id="site-nav" aria-label="Main"><ul>
    <li><a href="/collections/all">Shop all</a></li>
    <li><a href="/collections/new">New in</a></li>
    <li><a href="/pages/about">About</a></li>
  </ul></nav>
  <div class="tools">
    <form action="/search" method="get" role="search"><label for="q" style="position:absolute;left:-9999px">Search</label><input id="q" name="q" type="search" placeholder="Search products"><button type="submit">Search</button></form>
    <a href="/cart" aria-label="Cart">Cart (<span data-cart-count>0</span>)</a>
  </div>
</header>
<main>${body}</main>
<footer>
  <ul>
    <li><a href="/pages/contact">Contact</a></li>
    <li><a href="/pages/shipping-policy">Shipping policy</a></li>
    <li><a href="https://example.com/">Instagram</a></li>
  </ul>
  <label>Currency <select id="currency" name="currency"><option value="USD">USD</option><option value="CAD">CAD</option></select></label>
</footer>
${design ? '' : COOKIE_BANNER}${extra || ''}
<script>${clientJs}</script></body></html>`;
}

function card(p, i, design) {
  const alt = !design && i === 1 ? '' : ` alt="${p.title}"`;
  return `<a class="card" href="/products/${p.handle}"><img src="/images/${p.image}.svg"${alt} width="600" height="600"><h3>${p.title}</h3><span class="price" data-price="${p.price}"></span></a>`;
}

function page(pathname, query, design) {
  if (pathname === '/') {
    return layout({ design, title: 'Home', body: `
<section class="hero"><h1>Everyday Essentials</h1><p class="subtitle">Considered basics made to be worn every day.</p><a class="btn" href="/collections/all">Shop the collection</a></section>
<p class="shipping-note">${design ? 'Free shipping on orders over $50' : 'Free shiping on orders over $50'}</p>
<div class="grid">${PRODUCTS.map((p, i) => card(p, i, design)).join('')}</div>
<section class="faq"><h2>Questions</h2>
<button type="button" aria-expanded="false" aria-controls="faq-1" data-works>How long does delivery take?</button><div class="panel" id="faq-1" hidden>Orders arrive in 3–5 business days.</div>
<button type="button" aria-expanded="false" aria-controls="faq-2" ${design ? 'data-works' : 'data-broken'}>What is your returns policy?</button><div class="panel" id="faq-2" hidden>Returns are accepted within 30 days.</div>
</section>` });
  }
  if (pathname === '/collections/all' || pathname === '/collections/new') {
    let list = pathname === '/collections/new' ? PRODUCTS.slice(0, 2) : [...PRODUCTS];
    const sortBy = query.get('sort_by') || 'manual';
    if (sortBy === 'price-asc') list.sort((a, b) => a.price - b.price);
    if (sortBy === 'price-desc') list.sort((a, b) => b.price - a.price);
    const sortUi = pathname === '/collections/all' ? `<label>Sort by <select id="sort" name="sort_by">${[['manual', 'Featured'], ['price-asc', 'Price, low to high'], ['price-desc', 'Price, high to low']].map(([v, t]) => `<option value="${v}"${v === sortBy ? ' selected' : ''}>${t}</option>`).join('')}</select></label>` : '';
    return layout({ design, title: pathname === '/collections/new' ? 'New in' : 'Shop all', body: `<h1>${pathname === '/collections/new' ? 'New in' : 'Shop all'}</h1>${sortUi}<div class="grid">${list.map((p) => card(p, 0, true)).join('')}</div>` });
  }
  if (pathname === '/products/odd-socks') {
    // Deliberately unusual product markup: no radios, no "add to cart" wording, no quantity name.
    return layout({ design, title: 'Odd Socks', body: `<div class="pdp" id="odd-product"><img src="/images/tee.svg" alt="Odd Socks" width="600" height="600"><div>
<h1>Odd Socks</h1><p class="price" data-price="900"></p>
<div aria-label="Choose a size" style="display:flex;gap:8px;margin:20px 0">${['S', 'M', 'L'].map((z) => `<div role="radio" aria-checked="false" tabindex="0" data-size="${z}" style="border:1px solid #999;border-radius:6px;padding:8px 14px;cursor:pointer">${z}</div>`).join('')}</div>
<label>How many <input id="odd-qty" type="text" inputmode="numeric" value="1" style="width:60px"></label><br><br>
<button class="btn" type="button" id="odd-add">Put it in my basket</button><p id="odd-msg" role="status"></p></div></div>` });
  }
  const m = pathname.match(/^\/products\/([a-z-]+)$/);
  if (m) {
    const p = PRODUCTS.find((x) => x.handle === m[1]);
    if (!p) return null;
    const firstAvail = p.variants.find((v) => v.available);
    return layout({ design, title: p.title, body: `<div class="pdp"><img src="/images/${p.image}.svg" alt="${p.title}" width="600" height="600"><div>
<h1>${p.title}</h1><p class="price" data-price="${p.price}" data-product-price></p><p class="desc">Made from organic cotton for everyday ${design ? 'comfort' : 'comfrot'}.</p>
<form id="product-form" action="/cart/add" method="post" data-handle="${p.handle}" data-title="${p.title}" data-unit-price="${p.price}">
<fieldset><legend>Size</legend><div class="opts">${p.variants.map((v) => `<label><input type="radio" name="id" value="${v.id}" data-option="${v.option}" data-available="${v.available}"${v === firstAvail ? ' checked' : ''}>${v.option}${v.available ? '' : ' (sold out)'}</label>`).join('')}</div></fieldset>
<label for="quantity">Quantity</label><br><input class="qty" id="quantity" name="quantity" type="number" min="1" value="1"><br>
<button class="btn" type="submit" name="add">Add to cart</button><p id="status" class="status" role="status"></p></form></div></div>` });
  }
  if (pathname === '/cart') return layout({ design, title: 'Cart', body: '<h1>Your cart</h1><div id="cart-root"></div>' });
  if (pathname === '/search') {
    const q = (query.get('q') || '').trim();
    const hits = q ? PRODUCTS.filter((p) => p.title.toLowerCase().includes(q.toLowerCase())) : [];
    return layout({ design, title: 'Search', body: `<h1>Search</h1>${hits.length ? `<p>${hits.length} result(s) for “${escapeHtml(q)}”</p><div class="grid" data-search-results>${hits.map((p) => card(p, 0, true)).join('')}</div>` : `<p data-no-results>No results for “${escapeHtml(q)}”. Try another search.</p>`}` });
  }
  if (pathname === '/pages/about') return layout({ design, title: 'About', body: '<h1>About us</h1><p>We make everyday essentials.</p>' });
  if (pathname === '/pages/contact') return layout({ design, title: 'Contact', body: '<h1>Contact</h1><form action="/contact" method="post"><label for="email">Email</label><input id="email" name="email" type="email"><label for="msg">Message</label><textarea id="msg" name="msg"></textarea><button type="submit">Send</button></form>' });
  if (pathname === '/pages/lookbook') return layout({ design, title: 'Lookbook', body: '<h1>Lookbook</h1><p>Only reachable through the sitemap.</p>', extra: design ? '' : ODD_POPUP });
  if (pathname === '/checkout') return layout({ design, title: 'Checkout', body: '<h1>Checkout</h1><p>Payment form (fixture). QA must not submit.</p>' });
  return null;
}

function escapeHtml(s) { return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

export function startStorefront({ port = 0, host = '127.0.0.1', design = false } = {}) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', `http://${req.headers.host}`);
    const isDesign = design || u.searchParams.get('design') === '1';
    if (req.method === 'POST') { res.writeHead(405, { 'content-type': 'text/plain' }); res.end('POST not allowed in fixture'); return; }
    if (u.pathname === '/sitemap.xml') {
      const base = `http://${req.headers.host}`;
      const urls = ['/', '/collections/all', '/collections/new', '/pages/about', '/pages/lookbook', ...PRODUCTS.map((p) => `/products/${p.handle}`)];
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((x) => `<url><loc>${base}${x}</loc></url>`).join('')}</urlset>`);
      return;
    }
    if (u.pathname === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('User-agent: *\nDisallow: /checkout\nSitemap: /sitemap.xml\n'); return; }
    const img = u.pathname.match(/^\/images\/([a-z]+)\.svg$/);
    if (img) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); res.end(svgImage(img[1])); return; }
    if (u.pathname === '/collections/sale') { res.writeHead(301, { location: '/collections/all' }); res.end(); return; }
    const html = page(u.pathname, u.searchParams, isDesign);
    if (!html) { res.writeHead(404, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Not found</title><h1>404 Not found</h1>'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ url: `http://${host}:${addr.port}`, port: addr.port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await startStorefront({ port: Number(process.env.PORT || 4173) });
  console.log(`Fixture storefront at ${s.url}`);
}
