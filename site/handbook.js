(() => {
  'use strict';
  const DATA = window.WHALE_HB_DATA;
  const ITEMS = DATA.items;
  const BY_ID = new Map(ITEMS.map(x => [x.id, x]));
  const CAT_MAP = new Map(DATA.categories.map(c => [c.id, c]));

  let lang = 'zh';
  let scope = 'all';
  let view = 'landing';
  let currentId = '';
  let spyObserver = null;

  try {
    const savedLang = localStorage.getItem('whale_hb_lang');
    if (savedLang === 'en' || savedLang === 'zh') lang = savedLang;
  } catch {}

  const $ = (sel, root = document) => root.querySelector(sel);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const richEl = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    const parts = String(text || '').split(/`([^`]+)`/g);
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      if (i % 2 === 1) node.appendChild(el('code', '', parts[i]));
      else node.appendChild(document.createTextNode(parts[i]));
    }
    return node;
  };
  const T = k => (DATA.ui[lang] && DATA.ui[lang][k]) || DATA.ui.zh[k] || k;
  const pick = (obj, zhKey, enKey) => (lang === 'en' ? obj[enKey] : obj[zhKey]) || obj[zhKey] || '';
  const stateLabel = s => ({ on: T('stOn'), off: T('stOff'), guard: T('stGuard'), read: T('stRead') }[s] || s);
  const stateClass = s => ({ on: 'badge-on', off: 'badge-off', guard: 'badge-guard' }[s] || '');
  const catLabel = id => {
    const c = CAT_MAP.get(id);
    return c ? (lang === 'en' ? c.en : c.zh) : id;
  };

  function iconSvg(kind) {
    const map = {
      chat: 'M4 6h16v10H8l-4 4V6z',
      sun: 'M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M17.7 6.3l-1.4 1.4M7.7 16.3l-1.4 1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
      grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
      phone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm5 16h.01',
      spark: 'M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2L12 3z',
      brain: 'M9 4a3 3 0 0 0-3 3v1a3 3 0 0 0-2 5.2A3 3 0 0 0 6 18v1a2 2 0 0 0 4 0V4H9zm6 0h-1v15a2 2 0 0 0 4 0v-1a3 3 0 0 0 2-4.8A3 3 0 0 0 18 8V7a3 3 0 0 0-3-3z',
      shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z',
      wrench: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.4 2.4-2-2 2.4-2.4z',
      cal: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
      code: 'M8 9l-4 3 4 3M16 9l4 3-4 3M13.5 5l-3 14',
    };
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '19');
    svg.setAttribute('height', '19');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', map[kind] || map.grid);
    svg.appendChild(path);
    return svg;
  }

  function makeWhaleArt(side) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 380 230');
    svg.setAttribute('class', 'whale-art ' + (side === 'left' ? 'whale-left' : 'whale-right'));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const add = (tag, attrs) => {
      const n = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      svg.appendChild(n);
    };
    const sparkle = (cx, cy, r, op) => {
      add('path', {
        d: `M${cx} ${cy - r} Q${cx} ${cy} ${cx + r} ${cy} Q${cx} ${cy} ${cx} ${cy + r} Q${cx} ${cy} ${cx - r} ${cy} Q${cx} ${cy} ${cx} ${cy - r} Z`,
        fill: 'currentColor', 'fill-opacity': op, stroke: 'none',
      });
    };
    if (side === 'left') {
      // Layered ocean swells
      add('path', { d: 'M-10 158 Q48 138 106 158 T222 158 T340 156', 'stroke-width': '1.6', 'stroke-opacity': '0.32' });
      add('path', { d: 'M-10 180 Q58 158 126 178 T262 178 T370 172', 'stroke-width': '1.9', 'stroke-opacity': '0.50' });
      add('path', { d: 'M-10 204 Q72 184 150 202 T310 198 T390 192', 'stroke-width': '1.5', 'stroke-opacity': '0.26' });
      // Friendly swimming baby whale silhouette
      add('path', {
        d: 'M72 128 C78 92 114 74 152 80 C180 84 198 100 205 118 C209 128 201 140 186 144 C156 152 112 151 86 141 C72 136 62 139 50 144 C56 135 55 129 44 124 C55 120 65 123 72 128 Z',
        fill: 'currentColor', 'fill-opacity': '0.11', 'stroke-width': '2.1', 'stroke-opacity': '0.78',
      });
      // Soft belly curve & fin
      add('path', { d: 'M106 143 C130 135 166 135 191 140', 'stroke-width': '1.4', 'stroke-opacity': '0.45' });
      add('path', { d: 'M140 128 C148 138 145 147 136 148 C131 141 132 133 136 128', fill: 'currentColor', 'fill-opacity': '0.14', 'stroke-width': '1.6', 'stroke-opacity': '0.68' });
      // Eye & smile
      add('circle', { cx: '176', cy: '112', r: '3.2', fill: 'currentColor', 'fill-opacity': '0.82', stroke: 'none' });
      add('circle', { cx: '177.2', cy: '110.8', r: '1', fill: '#ffffff', 'fill-opacity': '0.9', stroke: 'none' });
      add('path', { d: 'M169 124 C178 128 190 127 197 121', 'stroke-width': '1.6', 'stroke-opacity': '0.68' });
      // Playful twin water spout
      add('path', { d: 'M152 79 C149 60 136 47 120 44', 'stroke-width': '2', 'stroke-opacity': '0.68' });
      add('path', { d: 'M155 79 C158 58 172 45 189 44', 'stroke-width': '2', 'stroke-opacity': '0.68' });
      add('path', { d: 'M153.5 76 L153.5 53', 'stroke-width': '1.5', 'stroke-opacity': '0.45' });
      // Water droplets & bubbles
      for (const [cx, cy, r, op] of [[113, 46, 3.2, 0.52], [196, 46, 3.0, 0.52], [153.5, 42, 2.4, 0.48], [228, 96, 5.5, 0.28], [244, 72, 3.4, 0.36], [260, 114, 2.6, 0.34], [84, 66, 4.2, 0.26], [34, 98, 6, 0.18]]) {
        add('circle', { cx, cy, r, fill: 'currentColor', 'fill-opacity': op, 'stroke-width': '1.1', 'stroke-opacity': op + 0.15 });
      }
      sparkle(216, 62, 7, 0.45);
      sparkle(102, 56, 5, 0.35);
      sparkle(276, 86, 4.5, 0.28);
    } else {
      // Right: gentle sea swells & rising whale tail fluke
      add('path', { d: 'M40 162 Q128 140 218 162 T392 158', 'stroke-width': '1.6', 'stroke-opacity': '0.32' });
      add('path', { d: 'M12 186 Q116 164 222 184 T392 178', 'stroke-width': '1.9', 'stroke-opacity': '0.50' });
      add('path', { d: 'M48 208 Q154 188 264 206 T392 200', 'stroke-width': '1.5', 'stroke-opacity': '0.26' });
      // Concentric water ripples
      add('ellipse', { cx: '234', cy: '148', rx: '64', ry: '12', 'stroke-width': '1.5', 'stroke-opacity': '0.42' });
      add('ellipse', { cx: '234', cy: '148', rx: '92', ry: '19', 'stroke-width': '1.2', 'stroke-opacity': '0.24' });
      // Graceful emerging whale tail fluke
      add('path', {
        d: 'M219 148 C221 128 226 112 232 100 C216 90 194 79 170 81 C182 96 196 108 214 114 C211 126 209 138 208 148',
        fill: 'currentColor', 'fill-opacity': '0.11', 'stroke-width': '2.1', 'stroke-opacity': '0.78',
      });
      add('path', {
        d: 'M247 148 C245 129 241 113 236 100 C253 88 276 76 300 79 C287 95 272 108 253 114 C256 126 258 138 259 148',
        fill: 'currentColor', 'fill-opacity': '0.11', 'stroke-width': '2.1', 'stroke-opacity': '0.78',
      });
      add('path', { d: 'M234 102 L234 146', 'stroke-width': '1.4', 'stroke-opacity': '0.35' });
      // Droplets, floating bubbles & sparkles
      for (const [cx, cy, r, op] of [[162, 72, 3.0, 0.45], [308, 70, 3.2, 0.45], [142, 108, 5.2, 0.25], [122, 82, 3.2, 0.34], [296, 114, 4.5, 0.28], [326, 98, 6.2, 0.20], [198, 56, 2.8, 0.36], [268, 52, 3.6, 0.32]]) {
        add('circle', { cx, cy, r, fill: 'currentColor', 'fill-opacity': op, 'stroke-width': '1.1', 'stroke-opacity': op + 0.15 });
      }
      sparkle(234, 62, 7.5, 0.46);
      sparkle(154, 92, 5, 0.34);
      sparkle(316, 56, 4.5, 0.28);
    }
    return svg;
  }

  function matchItem(item, q) {
    if (!q) return true;
    const hay = [
      item.id, item.code, item.titleZh, item.titleEn, item.sumZh, item.sumEn,
      catLabel(item.cat), item.surface, ...(item.aliases || []), ...(item.tools || []),
    ].join(' ').toLowerCase();
    return q.toLowerCase().trim().split(/\s+/).every(tok => hay.includes(tok));
  }

  function syncChrome() {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    document.title = lang === 'en'
      ? 'XiaoJingYu Feature Handbook · v' + DATA.version
      : '小鲸鱼功能手册 · v' + DATA.version;
    for (const node of document.querySelectorAll('[data-i18n]')) {
      node.textContent = T(node.dataset.i18n);
    }
    $('#theme').textContent = document.documentElement.dataset.theme === 'dark' ? '☀' : '☾';
    $('#lang').textContent = lang === 'en' ? '中文' : 'EN';
    $('#search').placeholder = T('sideSearchPh');
    const topQ = $('#top-q');
    if (topQ) topQ.placeholder = T('topSearchPh');
    const coreCount = ITEMS.filter(x => x.core).length;
    const allBtn = $('#scope button[data-scope="all"]');
    const coreBtn = $('#scope button[data-scope="core"]');
    allBtn.textContent = `${T('scopeAll')} ${ITEMS.length}`;
    coreBtn.textContent = `${T('scopeCore')} ${coreCount}`;
    allBtn.setAttribute('aria-pressed', String(scope === 'all'));
    coreBtn.setAttribute('aria-pressed', String(scope === 'core'));
    for (const a of document.querySelectorAll('.top-link[data-nav]')) {
      a.classList.toggle('active', a.dataset.nav === view);
    }
  }

  function buildSidebar() {
    const host = $('#cat-list');
    host.textContent = '';
    const q = $('#search').value.trim();
    const filtered = ITEMS.filter(item => (scope === 'all' || item.core) && matchItem(item, q));
    for (const cat of DATA.categories) {
      const list = filtered.filter(x => x.cat === cat.id);
      if (!list.length) continue;
      const det = el('details', 'cat-group');
      const hasActive = list.some(x => x.id === currentId);
      det.open = !!q || hasActive || cat.id === 'desktop' || cat.id === 'governance' || cat.id === 'life';
      const sum = el('summary');
      sum.append(el('span', '', lang === 'en' ? cat.en : cat.zh), el('span', 'cat-count', list.length));
      det.appendChild(sum);
      const box = el('div', 'cat-items');
      for (const item of list) {
        const a = el('a', 'nav-item' + (item.deep ? ' deep' : '') + (item.id === currentId ? ' active' : ''));
        a.href = '#item/' + item.id;
        a.textContent = pick(item, 'titleZh', 'titleEn').replace(/`/g, '');
        a.addEventListener('click', () => closeDrawer());
        box.appendChild(a);
      }
      det.appendChild(box);
      host.appendChild(det);
    }
    if (!filtered.length) {
      const empty = el('p', '', T('empty'));
      empty.style.cssText = 'padding:12px 6px;font-size:13px;color:var(--muted)';
      host.appendChild(empty);
    }
  }

  function openLightbox(src, cap) {
    $('#lb-img').src = src;
    $('#lb-img').alt = cap;
    $('#lb-cap').textContent = cap;
    $('#lightbox').hidden = false;
  }
  function closeLightbox() { $('#lightbox').hidden = true; $('#lb-img').src = ''; }

  function openDrawer() {
    $('#sidebar').classList.add('show');
    $('#shade').hidden = false;
    $('#hamb').setAttribute('aria-expanded', 'true');
    setTimeout(() => $('#search').focus(), 40);
  }
  function closeDrawer() {
    $('#sidebar').classList.remove('show');
    $('#shade').hidden = true;
    $('#hamb').setAttribute('aria-expanded', 'false');
  }

  function updateTopHits() {
    const input = $('#top-q');
    const hits = $('#top-hits');
    if (!input || !hits) return;
    const q = input.value.trim();
    hits.textContent = '';
    if (!q) { hits.hidden = true; return; }
    const matches = ITEMS.filter(x => matchItem(x, q));
    if (!matches.length) {
      hits.appendChild(el('div', 'hit-item', T('empty')));
      hits.hidden = false;
      return;
    }
    for (const item of matches.slice(0, 6)) {
      const b = el('button', 'hit-item');
      b.type = 'button';
      const head = el('div', 'hit-head');
      head.append(el('span', 'hit-code', pick(item, 'titleZh', 'titleEn')), el('span', 'hit-cat', catLabel(item.cat)));
      b.append(head, richEl('div', 'hit-desc', pick(item, 'sumZh', 'sumEn')));
      b.addEventListener('click', () => {
        hits.hidden = true;
        closeMobSearch();
        location.hash = '#item/' + item.id;
      });
      hits.appendChild(b);
    }
    const all = el('button', 'hit-all', `${T('seeAll')} (${matches.length})`);
    all.type = 'button';
    all.addEventListener('click', () => {
      hits.hidden = true;
      closeMobSearch();
      location.hash = '#index?q=' + encodeURIComponent(q);
    });
    hits.appendChild(all);
    hits.hidden = false;
  }

  function openMobSearch() {
    const wrap = $('#top-search-wrap');
    if (!wrap) return;
    wrap.classList.add('open');
    const btn = $('#mob-search-btn');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
  function closeMobSearch() {
    const wrap = $('#top-search-wrap');
    if (!wrap) return;
    wrap.classList.remove('open');
    const btn = $('#mob-search-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    const hits = $('#top-hits');
    if (hits) hits.hidden = true;
  }

  function renderLanding() {
    const host = $('#landing-view');
    host.textContent = '';

    const hero = el('section', 'hero');
    hero.append(el('div', 'ocean-bg'), makeWhaleArt('left'), makeWhaleArt('right'));
    const inner = el('div', 'hero-inner');
    const badge = el('div', 'hero-meta');
    badge.append(el('span', 'dot'), el('span', '', T('heroBadge')));
    inner.append(badge, el('h1', '', T('heroTitle')), el('p', 'hero-lead', T('heroLead')));

    const tryRow = el('div', 'try-row');
    tryRow.appendChild(el('span', '', T('tryLbl')));
    for (const chip of DATA.quickChips) {
      const b = el('button', 'try-chip', chip);
      b.type = 'button';
      b.addEventListener('click', () => {
        if (window.innerWidth <= 760) openMobSearch();
        const input = $('#top-q');
        if (input) {
          input.value = chip;
          input.focus();
          updateTopHits();
        }
      });
      tryRow.appendChild(b);
    }
    inner.appendChild(tryRow);
    hero.appendChild(inner);
    host.appendChild(hero);

    // Stats strip
    const strip = el('div', 'stats-strip');
    const sbox = el('div', 'stats-box');
    for (const s of DATA.stats) {
      const cell = el('div', 'stat-cell');
      cell.append(el('span', 'stat-num', s.num), el('span', 'stat-lbl', lang === 'en' ? s.en : s.zh));
      sbox.appendChild(cell);
    }
    strip.appendChild(sbox);
    host.appendChild(strip);

    // All 10 Categories Showcase
    const catsSec = el('section', 'cats-section');
    const cHead = el('div', 'cats-head');
    const headingText = lang === 'en'
      ? `${T('allCategories')} (${DATA.categories.length} · ${ITEMS.length})`
      : `${T('allCategories')}（${DATA.categories.length} 大分类 · ${ITEMS.length} 项）`;
    const cRight = el('div', 'cats-head-right');
    const legend = el('div', 'cat-legend');
    for (const [cls, lbl] of [['st-dot-on', T('legendOn')], ['st-dot-off', T('legendOff')], ['st-dot-guard', T('legendGuard')]]) {
      const sp = el('span');
      sp.append(el('i', 'st-dot ' + cls), el('span', '', lbl));
      legend.appendChild(sp);
    }
    const idxLink = el('a', '', T('fullIndexLink'));
    idxLink.href = '#index';
    cRight.append(legend, idxLink);
    cHead.append(el('h2', '', headingText), cRight);
    catsSec.appendChild(cHead);

    const grid = el('div', 'cat-grid');
    for (const cat of DATA.categories) {
      const list = ITEMS.filter(x => x.cat === cat.id);
      const card = el('div', 'cat-card');
      const head = el('div', 'cat-card-head');
      const titleBox = el('div', 'cat-card-title');
      titleBox.append(
        iconSvg(cat.icon || 'grid'),
        el('span', '', lang === 'en' ? cat.en : cat.zh),
        el('span', 'cat-cnt-pill', list.length),
      );
      const vLink = el('a', 'cat-view-link', T('viewCat'));
      vLink.href = '#index?cat=' + encodeURIComponent(cat.id);
      head.append(titleBox, vLink);

      const desc = el('p', 'cat-card-desc', lang === 'en' ? (cat.descEn || '') : (cat.descZh || ''));
      const itemsBox = el('div', 'cat-card-items');
      for (const item of list) {
        const a = el('a', 'cat-pill');
        a.href = '#item/' + item.id;
        a.title = `${item.code} — ${pick(item, 'sumZh', 'sumEn')}`;
        const dotCls = item.defaultState === 'on' ? 'st-dot-on' : item.defaultState === 'off' ? 'st-dot-off' : 'st-dot-guard';
        a.append(el('i', 'st-dot ' + dotCls), el('span', '', pick(item, 'titleZh', 'titleEn').replace(/`/g, '')));
        itemsBox.appendChild(a);
      }
      card.append(head, desc, itemsBox);
      grid.appendChild(card);
    }
    catsSec.appendChild(grid);
    host.appendChild(catsSec);

    // Quickstart Paths
    const pathsSec = el('section', 'paths-section');
    const pHead = el('div', 'dir-head');
    const pLink = el('a', '', T('allPaths'));
    pLink.href = '#paths';
    pHead.append(el('h2', '', T('learnPaths')), pLink);
    pathsSec.appendChild(pHead);
    const pGrid = el('div', 'paths-grid');
    for (const path of DATA.paths) {
      const card = el('a', 'course');
      card.href = '#paths';
      card.append(el('strong', '', lang === 'en' ? path.en : path.zh), el('span', 'course-chain', path.chain));
      pGrid.appendChild(card);
    }
    pathsSec.appendChild(pGrid);
    const setup = el('a', 'dir-sublink', T('setupLink'));
    setup.href = '#item/op-cli';
    pathsSec.appendChild(setup);
    host.appendChild(pathsSec);
  }

  function buildToc(sections) {
    const toc = $('#toc');
    toc.textContent = '';
    if (!sections.length) return;
    toc.appendChild(el('h4', '', T('onThisPage')));
    for (const [id, label] of sections) {
      const a = el('a', '', label);
      a.href = '#' + id;
      a.addEventListener('click', e => {
        e.preventDefault();
        const target = document.getElementById(id);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      toc.appendChild(a);
    }
    const assets = el('div', 'toc-assets');
    assets.appendChild(el('h4', '', T('quickLinks')));
    const l1 = el('a', '', T('navGallery')); l1.href = '#gallery';
    const l2 = el('a', '', T('navGlossary')); l2.href = '#glossary';
    const l3 = el('button', '', T('downloadOffline')); l3.type = 'button'; l3.addEventListener('click', exportOffline);
    assets.append(l1, l2, l3);
    toc.appendChild(assets);

    if (spyObserver) spyObserver.disconnect();
    const links = new Map([...toc.querySelectorAll('a[href^="#"]')].map(a => [a.getAttribute('href').slice(1), a]));
    spyObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          for (const a of links.values()) a.classList.remove('on');
          links.get(entry.target.id)?.classList.add('on');
        }
      }
    }, { rootMargin: '-80px 0px -65% 0px' });
    for (const [id] of sections) {
      const node = document.getElementById(id);
      if (node) spyObserver.observe(node);
    }
  }

  function renderSample(item) {
    const box = el('div', 'sample');
    const bar = el('div', 'toolbar');
    bar.appendChild(el('span', '', item.sampleLabel || item.code));
    const acts = el('div', 'tb-actions');
    let resNode = null;
    if (item.sampleOut) {
      const tog = el('button', 'tb-btn', T('hideOut'));
      tog.type = 'button';
      tog.setAttribute('aria-expanded', 'true');
      tog.addEventListener('click', () => {
        const open = resNode.hidden;
        resNode.hidden = !open;
        tog.setAttribute('aria-expanded', String(open));
        tog.textContent = open ? T('hideOut') : T('showOut');
      });
      acts.appendChild(tog);
    }
    const copy = el('button', 'tb-btn', T('copy'));
    copy.type = 'button';
    copy.addEventListener('click', () => {
      navigator.clipboard?.writeText(item.sample).catch(() => {});
      copy.textContent = T('copied');
      setTimeout(() => { copy.textContent = T('copy'); }, 1400);
    });
    acts.appendChild(copy);
    bar.appendChild(acts);
    const pre = el('pre', '', item.sample);
    box.append(bar, pre);
    if (item.sampleOut) {
      resNode = el('div', 'result');
      resNode.hidden = false;
      resNode.append(el('div', 'result-banner', item.sampleOutBanner || 'OK'), el('pre', '', item.sampleOut));
      box.appendChild(resNode);
    }
    return box;
  }

  function renderItem(id) {
    const item = BY_ID.get(id) || ITEMS[0];
    currentId = item.id;
    const art = $('#article');
    art.className = 'article';
    art.textContent = '';

    const crumb = el('div', 'crumb');
    const idxLink = el('a', '', T('navIndex')); idxLink.href = '#index';
    crumb.append(idxLink, ' / ', catLabel(item.cat));
    art.appendChild(crumb);

    const h1 = el('h1');
    h1.append(pick(item, 'titleZh', 'titleEn').replace(/`/g, ''));
    art.appendChild(h1);
    art.appendChild(richEl('p', 'lead', pick(item, 'sumZh', 'sumEn')));

    const meta = el('div', 'meta-row');
    meta.append(
      el('code', '', item.code),
      el('span', 'badge ' + stateClass(item.defaultState), stateLabel(item.defaultState)),
      el('span', 'badge', DATA.ui[lang].surfNames[item.surface] || item.surface),
    );
    art.appendChild(meta);

    const sections = [];
    const jumps = el('div', 'jumps');
    const addJump = (sid, label) => {
      sections.push([sid, label]);
      const a = el('button', 'jump-btn', label + ' ↓');
      a.type = 'button';
      a.addEventListener('click', () => document.getElementById(sid)?.scrollIntoView({ behavior: 'smooth' }));
      jumps.appendChild(a);
    };
    art.appendChild(jumps);

    if (item.figure) {
      const fig = el('figure', 'detail-fig');
      const img = el('img');
      img.src = item.figure.src;
      img.alt = lang === 'en' ? item.figure.capEn : item.figure.capZh;
      const cap = el('figcaption', '', img.alt);
      fig.append(img, cap);
      fig.addEventListener('click', () => openLightbox(item.figure.src, img.alt));
      art.appendChild(fig);
    }

    if (item.useZh || item.useEn) {
      addJump('sec-use', T('jumpUse'));
      const h2 = el('h2', '', T('secUse')); h2.id = 'sec-use';
      art.append(h2, richEl('p', '', pick(item, 'useZh', 'useEn')));
    }

    const stepsList = lang === 'en' ? (item.stepsEn || item.stepsZh) : (item.stepsZh || item.stepsEn);
    if (Array.isArray(stepsList) && stepsList.length) {
      addJump('sec-steps', T('jumpSteps'));
      const h2 = el('h2', '', T('secSteps')); h2.id = 'sec-steps';
      const ol = el('ol', 'steps-list');
      stepsList.forEach((stepText, idxStep) => {
        const li = el('li', 'step-row');
        li.append(el('span', 'step-num', String(idxStep + 1)), richEl('div', 'step-body', stepText));
        ol.appendChild(li);
      });
      art.append(h2, ol);
    }

    if (item.sample) {
      addJump('sec-quick', T('jumpQuick'));
      const h2 = el('h2', '', T('secQuick')); h2.id = 'sec-quick';
      art.append(h2, renderSample(item));
    }

    if (item.how && item.how.length) {
      addJump('sec-how', T('jumpHow'));
      const h2 = el('h2', '', T('secHow')); h2.id = 'sec-how';
      const expBtn = el('button', 'expand-btn', T('collapseAll'));
      expBtn.type = 'button';
      const dets = [];
      expBtn.addEventListener('click', () => {
        const allOpen = dets.every(d => d.open);
        for (const d of dets) d.open = !allOpen;
        expBtn.textContent = allOpen ? T('expandAll') : T('collapseAll');
      });
      h2.appendChild(expBtn);
      art.appendChild(h2);
      item.how.forEach(([title, zh, en]) => {
        const d = el('details', 'more');
        d.open = true;
        d.append(el('summary', '', title), richEl('div', 'more-body', lang === 'en' ? en : zh));
        dets.push(d);
        art.appendChild(d);
      });
    }

    if (item.opts && item.opts.length) {
      addJump('sec-opts', T('jumpOpts'));
      const h2 = el('h2', '', T('secOpts')); h2.id = 'sec-opts';
      art.appendChild(h2);
      const tw = el('div', 'table-wrap');
      const tbl = el('table', 'flag-table');
      const thead = el('thead');
      const tr = el('tr');
      for (const label of (lang === 'en' ? ['Item / Key', 'Default', 'Effect / Boundary'] : ['项目 / 键名', '默认 / 规格', '说明与边界'])) {
        tr.appendChild(el('th', '', label));
      }
      thead.appendChild(tr);
      const tbody = el('tbody');
      for (const row of item.opts) {
        const r = el('tr');
        const c1 = el('td'); c1.appendChild(el('code', '', row[0]));
        const c2 = el('td', '', lang === 'en' && row[3] ? row[3] : row[1]);
        const c3 = el('td'); c3.appendChild(richEl('span', '', lang === 'en' && row[4] ? row[4] : row[2]));
        r.append(c1, c2, c3);
        tbody.appendChild(r);
      }
      tbl.append(thead, tbody);
      tw.appendChild(tbl);
      art.appendChild(tw);
    }

    if (item.tools && item.tools.length) {
      addJump('sec-tools', T('jumpTools'));
      const h2 = el('h2', '', T('secTools')); h2.id = 'sec-tools';
      art.appendChild(h2);
      const tg = el('div', 'tool-grid');
      for (const tool of item.tools) tg.appendChild(el('span', 'tool-chip', tool));
      art.appendChild(tg);
    }

    if (item.pits && item.pits.length) {
      const note = el('div', 'note');
      note.appendChild(el('strong', '', T('secPit') + '：'));
      const ul = el('ul');
      ul.style.margin = '6px 0 0';
      for (const p of item.pits) ul.appendChild(richEl('li', '', p));
      note.appendChild(ul);
      art.appendChild(note);
    }

    const idx = ITEMS.indexOf(item);
    const foot = el('div', 'pn-foot');
    const prev = idx > 0 ? ITEMS[idx - 1] : null;
    const next = idx < ITEMS.length - 1 ? ITEMS[idx + 1] : null;
    if (prev) {
      const a = el('a', 'pn-link', '← ' + pick(prev, 'titleZh', 'titleEn'));
      a.href = '#item/' + prev.id;
      foot.appendChild(a);
    } else foot.appendChild(el('span'));
    if (next) {
      const a = el('a', 'pn-link', pick(next, 'titleZh', 'titleEn') + ' →');
      a.href = '#item/' + next.id;
      foot.appendChild(a);
    }
    art.appendChild(foot);
    buildToc(sections);
  }

  function renderIndex(initQ = '', initCat = '') {
    const art = $('#article');
    art.className = 'article wide';
    art.textContent = '';
    art.append(el('h1', '', T('indexTitle')), el('p', 'lead', T('indexLead')));

    const bar = el('div', 'filter-bar');
    const qIn = el('input'); qIn.type = 'search'; qIn.placeholder = T('searchPh'); qIn.value = initQ;
    const sSel = el('select');
    sSel.appendChild(new Option(T('fltAllSurface'), ''));
    for (const [k, v] of Object.entries(DATA.ui[lang].surfNames)) sSel.appendChild(new Option(v, k));
    const cSel = el('select');
    cSel.appendChild(new Option(T('fltAllCat'), ''));
    for (const c of DATA.categories) cSel.appendChild(new Option(lang === 'en' ? c.en : c.zh, c.id));
    if (initCat && CAT_MAP.has(initCat)) cSel.value = initCat;
    const dSel = el('select');
    dSel.appendChild(new Option(T('fltAllDefault'), ''));
    for (const k of ['on', 'off', 'guard']) dSel.appendChild(new Option(stateLabel(k), k));
    const cnt = el('span', 'filter-count'); cnt.setAttribute('aria-live', 'polite');
    bar.append(qIn, sSel, cSel, dSel, cnt);
    art.appendChild(bar);

    const tw = el('div', 'table-wrap');
    const tbl = el('table', 'idx-table');
    const thead = el('thead');
    const hr = el('tr');
    for (const [cls, lbl] of [['col-name', T('colName')], ['col-desc', T('colDesc')], ['col-cat', T('colCat')], ['col-st', T('colSt')]]) {
      hr.appendChild(el('th', cls, lbl));
    }
    thead.appendChild(hr);
    const tbody = el('tbody');
    tbl.append(thead, tbody);
    tw.appendChild(tbl);
    art.appendChild(tw);

    const drawRows = () => {
      tbody.textContent = '';
      const q = qIn.value.trim();
      const rows = ITEMS.filter(x =>
        (!sSel.value || x.surface === sSel.value) &&
        (!cSel.value || x.cat === cSel.value) &&
        (!dSel.value || x.defaultState === dSel.value) &&
        matchItem(x, q)
      );
      cnt.textContent = `${rows.length} / ${ITEMS.length}`;
      if (!rows.length) {
        const r = el('tr');
        const td = el('td', '', T('empty'));
        td.colSpan = 4;
        r.appendChild(td);
        tbody.appendChild(r);
        return;
      }
      for (const item of rows) {
        const tr = el('tr');
        const c1 = el('td');
        const a = el('a', 'idx-name', pick(item, 'titleZh', 'titleEn'));
        a.href = '#item/' + item.id;
        c1.append(a, el('span', 'idx-alias', item.code));
        const c2 = richEl('td', '', pick(item, 'sumZh', 'sumEn'));
        const c3 = el('td', '', catLabel(item.cat));
        const c4 = el('td');
        c4.appendChild(el('span', 'badge ' + stateClass(item.defaultState), stateLabel(item.defaultState)));
        tr.append(c1, c2, c3, c4);
        tbody.appendChild(tr);
      }
    };
    for (const ctrl of [qIn, sSel, cSel, dSel]) ctrl.addEventListener('input', drawRows);
    drawRows();
    buildToc([]);
  }

  function renderPaths() {
    const art = $('#article');
    art.className = 'article wide';
    art.textContent = '';
    art.append(el('h1', '', T('pathsTitle')), el('p', 'lead', T('pathsLead')));
    for (const path of DATA.paths) {
      const card = el('section', 'path-card');
      card.append(
        el('h3', '', lang === 'en' ? path.en : path.zh),
        el('span', 'course-chain', path.chain),
        el('p', '', lang === 'en' ? path.descEn : path.descZh),
      );
      const list = el('div', 'path-steps');
      for (const [num, targetId, zh, en] of path.steps) {
        const row = el('div', 'step-row');
        row.appendChild(el('span', 'step-num', num));
        const body = el('div');
        body.append(richEl('span', '', (lang === 'en' ? en : zh) + ' '));
        const target = BY_ID.get(targetId);
        if (target) {
          const a = el('a', '', `[${pick(target, 'titleZh', 'titleEn')}]`);
          a.href = '#item/' + targetId;
          body.appendChild(a);
        }
        row.appendChild(body);
        list.appendChild(row);
      }
      card.appendChild(list);
      art.appendChild(card);
    }
    buildToc([]);
  }

  function renderGallery() {
    const art = $('#article');
    art.className = 'article wide';
    art.textContent = '';
    art.append(el('h1', '', T('galleryTitle')), el('p', 'lead', T('galleryLead')));
    for (const [kind, heading] of [['shot', T('galleryShots')], ['diag', T('galleryDiags')]]) {
      art.appendChild(el('h2', '', heading));
      const grid = el('div', 'gallery-grid');
      for (const g of DATA.gallery.filter(x => x.kind === kind)) {
        const fig = el('figure', 'gal-card');
        const img = el('img');
        img.loading = 'lazy';
        img.src = g.src;
        img.alt = lang === 'en' ? g.en : g.zh;
        const cap = el('figcaption');
        cap.append(el('strong', '', img.alt), el('span', '', lang === 'en' ? g.descEn : g.descZh));
        fig.append(img, cap);
        fig.addEventListener('click', () => openLightbox(g.src, img.alt));
        grid.appendChild(fig);
      }
      art.appendChild(grid);
    }
    buildToc([]);
  }

  function renderGlossary() {
    const art = $('#article');
    art.className = 'article wide';
    art.textContent = '';
    art.append(el('h1', '', T('glossTitle')), el('p', 'lead', T('glossLead')));
    const dl = el('dl', 'gloss-grid');
    for (const g of DATA.glossary) {
      const card = el('div', 'gloss-card');
      card.append(el('dt', '', g.term), richEl('dd', '', lang === 'en' ? g.en : g.zh));
      dl.appendChild(card);
    }
    art.appendChild(dl);
    buildToc([]);
  }

  function exportOffline() {
    const lines = [
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
      `<title>${T('brand')} v${DATA.version}</title>`,
      '<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 20px;line-height:1.7;color:#152b40}h2{border-bottom:1px solid #dae4ef;padding-bottom:6px;margin-top:32px}code{background:#edf3fa;padding:2px 6px;border-radius:4px}.card{margin:12px 0;padding:12px 14px;border:1px solid #dae4ef;border-radius:8px}</style>',
      `</head><body><h1>${T('brand')}（v${DATA.version}）</h1><p>${T('heroLead')}</p>`,
    ];
    const esc = s => String(s || '').replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
    for (const cat of DATA.categories) {
      lines.push(`<h2>${esc(lang === 'en' ? cat.en : cat.zh)}</h2>`);
      for (const item of ITEMS.filter(x => x.cat === cat.id)) {
        lines.push(`<div class="card"><strong>${esc(pick(item, 'titleZh', 'titleEn'))}</strong> <code>${esc(item.code)}</code> · <em>${esc(stateLabel(item.defaultState))}</em><p>${esc(pick(item, 'sumZh', 'sumEn'))}</p>`);
        if (item.tools && item.tools.length) lines.push(`<p>${item.tools.map(t => `<code>${esc(t)}</code>`).join(' ')}</p>`);
        lines.push('</div>');
      }
    }
    lines.push('</body></html>');
    const blob = new Blob([lines.join('\n')], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a');
    a.href = url;
    a.download = `xiaojingyu-handbook-v${DATA.version}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function route() {
    const raw = (location.hash || '#/').replace(/^#\/?/, '');
    const [pathPart, queryPart] = raw.split('?');
    const params = new URLSearchParams(queryPart || '');
    currentId = '';

    if (!pathPart || pathPart === '/') {
      view = 'landing';
      document.body.className = 'landing';
      $('#landing-view').hidden = false;
      $('#doc-grid').hidden = true;
      renderLanding();
    } else {
      document.body.className = '';
      $('#landing-view').hidden = true;
      $('#doc-grid').hidden = false;
      if (pathPart === 'index') { view = 'index'; renderIndex(params.get('q') || '', params.get('cat') || ''); }
      else if (pathPart === 'paths') { view = 'paths'; renderPaths(); }
      else if (pathPart === 'gallery') { view = 'gallery'; renderGallery(); }
      else if (pathPart === 'glossary') { view = 'glossary'; renderGlossary(); }
      else if (pathPart.startsWith('item/')) { view = 'item'; renderItem(pathPart.slice(5)); }
      else { view = 'index'; renderIndex(''); }
      buildSidebar();
    }
    syncChrome();
    window.scrollTo({ top: 0 });
  }

  $('#theme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('whale_hb_theme', next); } catch {}
    syncChrome();
  });
  $('#lang').addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    try { localStorage.setItem('whale_hb_lang', lang); } catch {}
    route();
  });
  $('#search').addEventListener('input', buildSidebar);
  for (const btn of document.querySelectorAll('#scope button')) {
    btn.addEventListener('click', () => {
      scope = btn.dataset.scope;
      syncChrome();
      buildSidebar();
    });
  }
  $('#hamb').addEventListener('click', openDrawer);
  $('#shade').addEventListener('click', closeDrawer);
  $('#lb-close').addEventListener('click', closeLightbox);
  $('#lightbox').addEventListener('click', e => { if (e.target === $('#lightbox')) closeLightbox(); });
  $('#dl-offline').addEventListener('click', exportOffline);

  const topWrap = $('#top-search-wrap');
  const topForm = $('#top-search-form');
  const topQ = $('#top-q');
  const mobSearchBtn = $('#mob-search-btn');
  if (topQ) {
    topQ.addEventListener('input', updateTopHits);
    topQ.addEventListener('focus', () => { if (topQ.value.trim()) updateTopHits(); });
  }
  if (topForm) {
    topForm.addEventListener('submit', e => {
      e.preventDefault();
      const q = topQ ? topQ.value.trim() : '';
      const hits = $('#top-hits'); if (hits) hits.hidden = true;
      closeMobSearch();
      location.hash = q ? '#index?q=' + encodeURIComponent(q) : '#index';
    });
  }
  if (mobSearchBtn) {
    mobSearchBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (topWrap?.classList.contains('open')) closeMobSearch();
      else { openMobSearch(); topQ?.focus(); }
    });
  }
  document.addEventListener('click', e => {
    if (topWrap && !topWrap.contains(e.target) && e.target !== mobSearchBtn && !mobSearchBtn?.contains(e.target)) {
      const hits = $('#top-hits'); if (hits) hits.hidden = true;
      if (window.innerWidth <= 760) closeMobSearch();
    }
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeLightbox();
      closeDrawer();
      closeMobSearch();
    } else if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) {
      e.preventDefault();
      if (window.innerWidth <= 760) openMobSearch();
      if (topQ) { topQ.focus(); topQ.select?.(); }
    }
  });

  window.addEventListener('hashchange', route);
  route();
})();
