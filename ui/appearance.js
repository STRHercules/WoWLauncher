'use strict';
// Server-driven appearance: branding colors, product name, logo, tagline, links, announcement banner and
// social feature switches, published from the CDN admin panel (/api/v2/config.json). The admin's launcher
// preview runs this same code, so what it shows is what players get.
(() => {
  const DEFAULTS = {
    branding: { productName: 'Esteria', tagline: '', accent: '#b88a44', background: '#14171c', panel: '#1a1e24', text: '#eef1f5',
      logoUrl: '', wordmarkUrl: '', websiteUrl: '', discordUrl: '', supportUrl: '' },
    announcement: { enabled: false, level: 'info', text: '' },
    features: { direct: true, friends: true, groups: true, attachments: true, characterPresence: true }
  };
  const CACHE_KEY = 'esteria.appearance.v1';

  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const hsl = (hex) => {
    const [r, g, b] = rgb(hex);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    if (!d) return { h: 0, s: 0, l };
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { h: ((h * 60) + 360) % 360, s, l };
  };
  const pct = (n) => `${Math.max(0, Math.min(100, n * 100)).toFixed(1)}%`;

  // The stock stylesheet hard-codes every grey and brown. Re-express each one relative to the four theme
  // colors so that, with the stock palette, the result is the original look, and any other palette recolors
  // every surface consistently. Status colors (green, red, blue) are left alone.
  const anchors = { bg: hsl(DEFAULTS.branding.background).l, panel: hsl(DEFAULTS.branding.panel).l, text: hsl(DEFAULTS.branding.text).l, accent: hsl(DEFAULTS.branding.accent).l };
  function themedColor(hex) {
    const { h, s, l } = hsl(hex);
    const accentHue = s > 0.2 && h >= 15 && h <= 55;
    if (accentHue) {
      return l <= anchors.accent
        ? `color-mix(in srgb, var(--accent) ${pct(l / anchors.accent)}, var(--bg))`
        : `color-mix(in srgb, var(--text) ${pct((l - anchors.accent) / (1 - anchors.accent))}, var(--accent))`;
    }
    if (s > 0.3) return hex;
    if (l < anchors.bg) return `color-mix(in srgb, #000 ${pct((anchors.bg - l) / anchors.bg)}, var(--bg))`;
    const t = (l - anchors.bg) / (anchors.text - anchors.bg);
    const tp = (anchors.panel - anchors.bg) / (anchors.text - anchors.bg);
    return t <= tp
      ? `color-mix(in srgb, var(--panel) ${pct(t / tp)}, var(--bg))`
      : `color-mix(in srgb, var(--text) ${pct((t - tp) / (1 - tp))}, var(--panel))`;
  }
  const recolor = (css) => css.replace(/#[0-9a-fA-F]{6}\b/g, (hex) => themedColor(hex));
  // The :root block defines the theme variables themselves. Those lines are dropped (applyTheme sets them) and
  // its other colors recolored, because a variable defined in terms of itself never resolves.
  function themeCss(css) {
    const root = css.match(/:root\s*\{[^}]*\}/)?.[0] || '';
    const kept = root.replace(/--(bg|panel|panel-2|panel-3|text|accent|accent-strong|accent-deep)\s*:[^;]+;/g, '');
    // Status banners keep their own warning colors; protect those rules from recoloring.
    const protectedRules = [];
    const rest = css.replace(root, '').replace(/\.announcement[^{]*\{[^}]*\}/g, (rule) => `/*@${protectedRules.push(rule) - 1}@*/`);
    return `${recolor(kept)}\n${recolor(rest)}`.replace(/\/\*@(\d+)@\*\//g, (_, i) => protectedRules[Number(i)]);
  }

  let baseCss = null;
  async function stylesheetText() {
    if (baseCss !== null) return baseCss;
    try {
      const link = document.querySelector('link[rel=stylesheet][href$="styles.css"]');
      baseCss = await (await fetch(link ? link.href : './styles.css')).text();
    } catch {
      baseCss = '';
    }
    return baseCss;
  }

  const merge = (config) => ({
    branding: { ...DEFAULTS.branding, ...(config?.branding || {}) },
    announcement: { ...DEFAULTS.announcement, ...(config?.announcement || {}) },
    features: { ...DEFAULTS.features, ...(config?.features || {}) }
  });
  const isStock = (b) => ['accent', 'background', 'panel', 'text'].every((k) => String(b[k]).toLowerCase() === DEFAULTS.branding[k]);

  async function applyTheme(b) {
    let style = document.getElementById('appearanceTheme');
    if (isStock(b)) {
      style?.remove();
      return;
    }
    const css = await stylesheetText();
    if (!css) return;
    if (!style) {
      style = document.createElement('style');
      style.id = 'appearanceTheme';
      document.head.append(style);
    }
    style.textContent =
      `:root{--bg:${b.background};--panel:${b.panel};--text:${b.text};--accent:${b.accent};` +
      `--accent-strong:color-mix(in srgb, ${b.accent} 78%, #fff);--accent-deep:color-mix(in srgb, ${b.accent} 55%, ${b.background});` +
      `--panel-2:color-mix(in srgb, ${b.panel} 82%, ${b.text});--panel-3:color-mix(in srgb, ${b.panel} 70%, ${b.text});}` +
      themeCss(css);
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', b.panel);
  }

  function ensureNodes() {
    const content = document.getElementById('mainContent');
    if (content && !document.getElementById('announcement')) {
      const banner = document.createElement('div');
      banner.id = 'announcement';
      banner.className = 'announcement';
      banner.setAttribute('role', 'status');
      banner.hidden = true;
      content.prepend(banner);
    }
    const identity = document.querySelector('.game-identity');
    if (identity && !document.getElementById('gameTagline')) {
      const tagline = document.createElement('div');
      tagline.id = 'gameTagline';
      tagline.className = 'game-tagline';
      tagline.hidden = true;
      identity.append(tagline);
    }
    const panel = document.querySelector('.social-panel');
    if (panel && !document.getElementById('friendsDisabled')) {
      const note = document.createElement('div');
      note.id = 'friendsDisabled';
      note.className = 'friends-empty';
      note.hidden = true;
      note.textContent = 'Friends are turned off right now.';
      panel.append(note);
    }
  }

  async function applyAppearance(input) {
    const config = merge(input);
    const { branding: b, announcement: a, features: f } = config;
    ensureNodes();
    await applyTheme(b);

    const name = b.productName || DEFAULTS.branding.productName;
    document.title = `${name} Launcher`;
    document.querySelector('.brand')?.setAttribute('aria-label', name);
    const brandName = document.querySelector('.brand-name');
    if (brandName) brandName.textContent = name;
    const resolve = (url) => {
      if (!url || !url.startsWith('/') || location.pathname.startsWith('/launcher-preview')) return url;
      return `${String(window.appState?.settings?.accountApi || '').replace(/\/+$/, '')}${url}`;
    };
    const logo = document.querySelector('.game-logo');
    if (logo) {
      logo.alt = name;
      logo.dataset.stock ??= logo.getAttribute('src');
      logo.src = resolve(b.wordmarkUrl) || logo.dataset.stock;
    }
    const mark = document.querySelector('.brand-mark');
    if (mark) {
      mark.dataset.stock ??= mark.getAttribute('src');
      mark.src = resolve(b.logoUrl) || mark.dataset.stock;
    }

    const tagline = document.getElementById('gameTagline');
    if (tagline) {
      tagline.textContent = b.tagline;
      tagline.hidden = !b.tagline;
    }

    const banner = document.getElementById('announcement');
    if (banner) {
      banner.textContent = a.text;
      banner.className = `announcement ${a.level}`;
      banner.hidden = !(a.enabled && a.text.trim());
    }

    const nav = document.querySelector('.game-links');
    if (nav) {
      nav.querySelectorAll('[data-appearance-link]').forEach((el) => el.remove());
      for (const [label, url, icon] of [['Website', b.websiteUrl, '◈'], ['Discord', b.discordUrl, '◉'], ['Support', b.supportUrl, '?']]) {
        if (!url) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.appearanceLink = label;
        const mark = document.createElement('span');
        mark.className = 'link-icon';
        mark.textContent = icon;
        const text = document.createElement('span');
        text.textContent = label;
        button.append(mark, text);
        button.addEventListener('click', () => (typeof openExternal === 'function' ? openExternal(url) : window.open(url, '_blank')));
        nav.append(button);
      }
    }

    document.body.classList.toggle('feature-no-friends', !f.friends);
    document.body.classList.toggle('feature-no-direct', !f.direct);
    document.body.classList.toggle('feature-no-groups', !f.groups);
    document.body.classList.toggle('feature-no-attachments', !f.attachments);
    document.body.classList.toggle('feature-no-presence', !f.characterPresence);
    const disabled = document.getElementById('friendsDisabled');
    if (disabled) disabled.hidden = f.friends;
    window.appearanceConfig = config;
    return config;
  }

  async function loadAppearance() {
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (cached) await applyAppearance(cached);
    } catch {}
    const base = String(window.appState?.settings?.accountApi || '').replace(/\/+$/, '');
    if (!base) return;
    try {
      const response = await fetch(`${base}/api/v2/config.json`, { cache: 'no-store' });
      if (!response.ok) return;
      const config = await response.json();
      await applyAppearance(config);
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(config)); } catch {}
    } catch (error) {
      console.warn('Could not load launcher appearance', error);
    }
  }

  window.applyAppearance = applyAppearance;
  window.loadAppearance = loadAppearance;
  // The admin preview drives applyAppearance itself and must not fetch a live config.
  if (!location.pathname.startsWith('/launcher-preview')) {
    window.addEventListener('DOMContentLoaded', () => {
      setTimeout(loadAppearance, 1500);
      setInterval(loadAppearance, 10 * 60 * 1000);
    }, { once: true });
  }
})();
