/* CaptionPilot business module — AI social captions + hashtags, built locally.
   CaptionPilot never connects to a social platform API, never authenticates with a
   platform, and never publishes or schedules anything: it produces text the user copies
   and posts themselves. Hashtags are a local algorithm (topic + self-built tag library),
   not scraped from any platform. Captions are AI-generated via the user's own key. */
export const MODULE = {
  id: 'captionpilot',
  title: 'Caption Studio',
  order: 40,
  async init(ctx) {
    const api = makeCaptionPilot(ctx);
    ctx.cap = api;
    return api;
  },
  render(el) {
    renderStudio(el);
  }
};

/* ------------------------------------------------------------------ */
/* Self-built caption templates (>=10). Not copied from any competitor. */
const TEMPLATE_LIB = [
  { name: 'Question hook', text: 'Ever wondered about {topic}? Here is what I learned.' },
  { name: 'Story', text: 'I used to struggle with {topic}. Then I found a better way.' },
  { name: 'Listicle', text: '3 things about {topic} you should know before you start.' },
  { name: 'Call to action', text: 'If {topic} matters to you, save this post for later.' },
  { name: 'How-to', text: 'Here is how I approach {topic} in three simple steps.' },
  { name: 'Myth vs fact', text: 'Myth: {topic} is only for experts. Fact: anyone can learn it.' },
  { name: 'Behind the scenes', text: 'A behind-the-scenes look at how I work on {topic}.' },
  { name: 'Quote-style', text: '"The best time to start {topic} was yesterday. The next best is today."' },
  { name: 'Q&A', text: 'Q: What is the one thing about {topic} most people get wrong?' },
  { name: 'Resource', text: 'I put together a quick guide on {topic}. Link in my profile.' },
  { name: 'Progress', text: 'Week 3 of working on {topic}. Small steps, steady wins.' },
  { name: 'Tip', text: 'A small {topic} tip that makes a big difference: consistency beats intensity.' }
];

/* Local hashtag library per platform (self-built defaults, not scraped). */
const PLATFORM_TAGS = {
  ig: ['#instagood', '#photooftheday', '#instadaily', '#reels', '#explorepage', '#ig'],
  tiktok: ['#fyp', '#foryou', '#viral', '#tiktok', '#trending', '#foryoupage'],
  x: ['#thread', '#buildinpublic', '#now', '#xcommunity', '#daily'],
  linkedin: ['#professional', '#career', '#linkedin', '#growth', '#leadership', '#networking']
};

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function todayStr() {
  const d = new Date();
  const p = (n) => ('0' + n).slice(-2);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/* Local hashtag algorithm: topic keywords + platform tag library, deduped, capped. */
function localTags(topic, platformId) {
  const words = String(topic || '')
    .split(/[\s,.#!?]+/)
    .map((w) => w.trim().toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter((w) => w.length >= 3);
  const out = [];
  const seen = {};
  for (const w of words) {
    const t = '#' + w;
    if (!seen[t]) { seen[t] = 1; out.push(t); }
    if (out.length >= 8) break;
  }
  for (const t of (PLATFORM_TAGS[platformId] || [])) {
    if (!seen[t]) { seen[t] = 1; out.push(t); }
    if (out.length >= 15) break;
  }
  return out;
}

function fallbackCaption(topic, tone, platformId) {
  const label = ({ ig: 'Instagram', tiktok: 'TikTok', x: 'X', linkedin: 'LinkedIn' })[platformId] || 'this platform';
  return 'A ' + (tone || 'professional') + ' take on ' + (topic || 'your topic') + ' for ' + label + ' — AI-generated, informational, review before posting.';
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}

/* ------------------------------------------------------------------ */

function makeCaptionPilot(ctx) {
  const cfg = (ctx.config && ctx.config.captionpilot) || {};
  const FREE_MAX = cfg.freeGenerations == null ? 10 : cfg.freeGenerations;
  const db = ctx.db;
  const pro = ctx.pro;
  const gemini = ctx.gemini;
  const settings = ctx.settings;
  const DAILY_KEY = 'captionpilot_daily';

  const api = {
    freeMax: FREE_MAX,
    isPro: () => Boolean(pro && pro.isPro && pro.isPro()),
    dailyInfo() {
      let d;
      try { d = JSON.parse(localStorage.getItem(DAILY_KEY) || '{}'); } catch (e) { d = {}; }
      if (d.date !== todayStr()) d = { date: todayStr(), used: 0 };
      const used = Math.max(0, Number(d.used) || 0);
      return { used, max: FREE_MAX, remaining: Math.max(0, FREE_MAX - used), date: d.date };
    },
    localTags,
    templates: () => {
      return db.getAll('templates').then((rows) => {
        if (rows.length) return rows;
        const recs = TEMPLATE_LIB.map((t, i) => ({ id: i + 1, name: t.name, text: t.text, createdAt: Date.now() }));
        return Promise.all(recs.map((r) => db.add('templates', r).then((id) => { r.id = id; return r; })));
      });
    },
    /* Main generation. input = { topic, tone, platforms:[ids], mock }. */
    generate: async (input) => {
      const topic = String(input.topic || '').trim();
      if (!topic) return { ok: false, error: 'Enter a topic first.' };
      const tone = input.tone || 'professional';
      const platforms = (input.platforms && input.platforms.length) ? input.platforms : ['ig'];
      const daily = api.dailyInfo();
      if (!api.isPro() && daily.used >= FREE_MAX) {
        return { ok: false, error: 'Daily limit reached (' + FREE_MAX + ' per day). Upgrade to Pro to generate more.', limit: true };
      }
      const tagsByPlatform = {};
      platforms.forEach((p) => { tagsByPlatform[p] = localTags(topic, p); });

      const key = settings ? settings.getKey() : '';
      const mock = !!input.mock;
      if (!key && !mock) {
        return { ok: false, needsKey: true, error: 'Add your Gemini key in Settings to generate captions (hashtags generated locally).', tagsByPlatform };
      }
      const inputText = 'Topic: ' + topic + '\nTone: ' + tone + '\nPlatforms: ' + platforms.join(', ');
      const r = await gemini.extract(inputText, { apiKey: key, provider: 'gemini', mock });
      if (!r.ok) {
        return { ok: false, error: r.error || 'Generation failed.', tagsByPlatform, daily };
      }
      const versions = normalizeVersions(r.data.versions, platforms, topic, tone);
      if (!api.isPro()) incrementDaily();
      const rec = { id: null, topic, tone, platforms, versions, tagsByPlatform, createdAt: Date.now() };
      if (api.isPro()) {
        rec.id = await db.add('captions', rec);
      }
      return { ok: true, versions, tagsByPlatform, daily: api.dailyInfo(), rec };
    },
    copyText,
    calendar: () => db.getAll('calendar'),
    addCalendar: (d) => db.add('calendar', d),
    updateCalendar: (id, d) => db.update('calendar', id, d),
    removeCalendar: (id) => db.remove('calendar', id),
    history: () => db.getAll('captions'),
    removeCaption: (id) => db.remove('captions', id)
  };

  function incrementDaily() {
    const d = api.dailyInfo();
    localStorage.setItem(DAILY_KEY, JSON.stringify({ date: d.date, used: d.used + 1 }));
  }

  function normalizeVersions(raw, platforms, topic, tone) {
    const list = Array.isArray(raw) ? raw : [];
    const out = [];
    for (const p of platforms) {
      const label = ({ ig: 'Instagram', tiktok: 'TikTok', x: 'X', linkedin: 'LinkedIn' })[p] || p;
      const mine = list.filter((v) => {
        const s = String((v && v.platform) || '');
        return s.toLowerCase().indexOf(p) >= 0 || s.toLowerCase().indexOf(label.toLowerCase()) >= 0;
      });
      const texts = mine.map((v) => String((v && v.text) || '').trim()).filter(Boolean);
      for (let i = 0; i < 3; i++) {
        out.push({ platform: p, text: texts[i] || fallbackCaption(topic, tone, p) });
      }
    }
    return out;
  }

  return api;
}

/* ------------------------------------------------------------------ */

function renderStudio(el) {
  const api = el.__api;
  const cfg = el.__cfg || {};
  const platforms = cfg.platforms || [{ id: 'ig', label: 'Instagram' }, { id: 'tiktok', label: 'TikTok' }, { id: 'x', label: 'X' }, { id: 'linkedin', label: 'LinkedIn' }];
  const tones = cfg.tones || [{ id: 'professional', label: 'Professional' }, { id: 'casual', label: 'Casual' }, { id: 'humorous', label: 'Humorous' }, { id: 'inspirational', label: 'Inspirational' }, { id: 'educational', label: 'Educational' }];
  const isPro = api.isPro();
  const selectedPlatforms = { ig: true, tiktok: false, x: false, linkedin: false };
  let mockOn = false;

  const proPanel = (title, body) =>
    '<div class="panel"><div class="row between"><h3>' + title + '</h3><span class="badge">Pro</span></div>' +
    (isPro ? body : '<p class="muted small">This is a Pro feature. Upgrade to Pro to use the ' + title.toLowerCase() + '.</p>') +
    '</div>';

  el.innerHTML =
    '<div class="panel">' +
      '<h2>Caption Studio</h2>' +
      '<p class="muted small">Enter a topic, pick a tone and platforms, and get caption versions plus hashtag suggestions. CaptionPilot never posts or schedules anything — it only produces text you copy yourself. Captions are AI-generated, informational, and may contain errors; hashtags are algorithmic suggestions, review before posting.</p>' +
      '<label><span>Topic *</span><input data-x="topic" placeholder="e.g. morning routine, home coffee, small business tips" /></label>' +
      '<div class="grid2">' +
      '  <label><span>Tone</span><select data-x="tone">' + tones.map((t) => '<option value="' + t.id + '">' + t.label + '</option>').join('') + '</select></label>' +
      '  <label><span>Platforms</span><div class="chips" data-x="platforms">' +
      platforms.map((p) => '<span class="chip' + (selectedPlatforms[p.id] ? ' active' : '') + '" data-plat="' + p.id + '">' + p.label + '</span>').join('') +
      '</div></label>' +
      '</div>' +
      '<div class="row">' +
      '  <button class="primary" data-x="generate" type="button">Generate captions</button>' +
      '  <label class="inline"><input data-x="mock" type="checkbox" /> Offline test (mock)</label>' +
      '  <span class="muted small" data-x="status"></span>' +
      '</div>' +
      '<p class="muted small" data-x="daily"></p>' +
      '<p class="muted small">AI uses your own Gemini key (Settings). We are not in the middle.</p>' +
    '</div>' +

    '<div class="panel">' +
      '<h3>Generated</h3>' +
      '<div data-x="results"><p class="empty">Nothing generated yet.</p></div>' +
    '</div>' +

    proPanel('Publishing calendar',
      '<div class="add-form">' +
      '<div class="grid2">' +
      '  <label><span>Date</span><input data-x="cal-date" type="date" /></label>' +
      '  <label><span>Platform</span><select data-x="cal-platform">' + platforms.map((p) => '<option value="' + p.id + '">' + p.label + '</option>').join('') + '</select></label>' +
      '</div>' +
      '<label><span>Content</span><textarea data-x="cal-content" rows="3" placeholder="Draft caption for this date"></textarea></label>' +
      '<div class="row"><button class="ghost" data-x="cal-add" type="button">Add draft</button><span class="muted small" data-x="cal-status"></span></div>' +
      '</div>' +
      '<div data-x="cal-list"></div>') +

    proPanel('Template library',
      '<p class="muted small">Self-built caption templates. Click to copy a template.</p>' +
      '<div class="chips" data-x="tpl-list"></div>') +

    proPanel('History',
      '<label><span>Search</span><input data-x="hist-search" placeholder="Search past captions" /></label>' +
      '<div data-x="hist-list"></div>');

  const q = (x) => el.querySelector('[data-x="' + x + '"]');
  const status = (t) => { q('status').textContent = t; };
  const platformLabel = (id) => (platforms.find((p) => p.id === id) || {}).label || id;

  function refreshDaily() {
    const d = api.dailyInfo();
    q('daily').textContent = api.isPro()
      ? 'Pro — unlimited generations.'
      : 'Free tier: ' + d.used + ' of ' + d.max + ' generations used today (resets daily).';
  }

  el.querySelectorAll('[data-plat]').forEach((chip) => {
    chip.addEventListener('click', () => {
      selectedPlatforms[chip.dataset.plat] = !selectedPlatforms[chip.dataset.plat];
      chip.classList.toggle('active', selectedPlatforms[chip.dataset.plat]);
    });
  });
  q('mock').addEventListener('change', () => { mockOn = q('mock').checked; });

  q('generate').addEventListener('click', async () => {
    const topic = q('topic').value.trim();
    if (!topic) { status('Enter a topic first.'); return; }
    const plats = Object.keys(selectedPlatforms).filter((p) => selectedPlatforms[p]);
    status('Generating…');
    const r = await api.generate({ topic, tone: q('tone').value, platforms: plats, mock: mockOn });
    if (!r.ok) {
      status(r.error || 'Generation failed.');
      if (r.tagsByPlatform) renderResults(r.tagsByPlatform, null, plats);
      refreshDaily();
      return;
    }
    status('Generated. Hashtags are local algorithmic suggestions; captions are AI-generated — review before posting.');
    renderResults(r.tagsByPlatform, r.versions, plats);
    refreshDaily();
  });

  function renderResults(tagsByPlatform, versions, plats) {
    const box = q('results');
    if (!versions) {
      box.innerHTML = (plats || []).map((p) =>
        '<h4>' + platformLabel(p) + '</h4>' +
        '<div class="row"><span class="muted small">No captions (add your Gemini key).</span></div>' +
        tagsRow(p, tagsByPlatform[p])) .join('') || '<p class="empty">Nothing generated yet.</p>';
      return;
    }
    const byPlatform = {};
    versions.forEach((v) => { (byPlatform[v.platform] = byPlatform[v.platform] || []).push(v); });
    box.innerHTML = (plats || Object.keys(byPlatform)).map((p) => {
      const vs = byPlatform[p] || [];
      return '<h4>' + platformLabel(p) + '</h4>' +
        vs.map((v, i) =>
          '<div class="item">' +
          '<pre data-v="' + p + ':' + i + '">' + esc(v.text) + '</pre>' +
          '<div class="row"><button class="ghost" data-copy="' + p + ':' + i + '">Copy</button>' +
          '<button class="ghost" data-savecal="' + p + ':' + i + '"' + (api.isPro() ? '' : ' disabled') + '>Save to calendar</button></div>' +
          '</div>').join('') +
        tagsRow(p, tagsByPlatform[p]) +
        '<p class="muted small">Hashtags: local algorithmic suggestions for ' + platformLabel(p) + ' — review before posting.</p>';
    }).join('');
    box.querySelectorAll('[data-copy]').forEach((b) => {
      b.addEventListener('click', async () => {
        const [p, i] = b.dataset.copy.split(':');
        const v = byPlatform[p][Number(i)];
        const ok = await api.copyText(v.text);
        status(ok ? 'Caption copied.' : 'Copy failed.');
      });
    });
    box.querySelectorAll('[data-savecal]').forEach((b) => {
      b.addEventListener('click', async () => {
        if (!api.isPro()) { status('Upgrade to Pro to save drafts to the calendar.'); return; }
        const [p, i] = b.dataset.savecal.split(':');
        const v = byPlatform[p][Number(i)];
        await api.addCalendar({ id: null, date: todayStr(), platform: p, content: v.text, createdAt: Date.now() });
        status('Saved to calendar (today).');
        renderCalendar();
      });
    });
    box.querySelectorAll('[data-tags]').forEach((b) => {
      b.addEventListener('click', async () => {
        const ok = await api.copyText(b.dataset.tagsText || '');
        status(ok ? 'Hashtags copied.' : 'Copy failed.');
      });
    });
  }

  function tagsRow(p, tags) {
    const list = (tags || []);
    if (!list.length) return '';
    return '<div class="row"><button class="ghost" data-tags data-tags-text="' + esc(list.join(' ')) + '">Copy tags</button>' +
      '<span class="muted small">' + esc(list.join(' ')) + '</span></div>';
  }

  function renderCalendar() {
    const box = q('cal-list');
    if (!box) return;
    api.calendar().then((rows) => {
      const sorted = rows.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
      box.innerHTML = sorted.length ? '' : '<p class="empty">No drafts yet. Save a generated caption or add a draft above.</p>';
      sorted.forEach((r) => {
        const item = document.createElement('div');
        item.className = 'item';
        item.innerHTML =
          '<div style="min-width:150px;"><strong>' + esc(r.date || '') + '</strong><span class="muted small"> — ' + platformLabel(r.platform) + '</span></div>' +
          '<div class="grow"><p class="small">' + esc(r.content || '') + '</p></div>' +
          '<div class="row"><button class="ghost" data-a="edit" type="button">Edit</button><button class="ghost btn-inline danger" data-a="del" type="button">Delete</button></div>';
        item.querySelector('[data-a="edit"]').addEventListener('click', () => {
          q('cal-date').value = r.date || '';
          q('cal-platform').value = r.platform || 'ig';
          q('cal-content').value = r.content || '';
          q('cal-status').textContent = 'Editing draft id ' + r.id + ' — press "Add draft" to save.';
          item.dataset.editing = r.id;
        });
        item.querySelector('[data-a="del"]').addEventListener('click', async () => {
          await api.removeCalendar(r.id);
          renderCalendar();
        });
        box.appendChild(item);
      });
    });
  }

  const calAdd = q('cal-add');
  if (calAdd) calAdd.addEventListener('click', async () => {
    if (!api.isPro()) { q('cal-status').textContent = 'Upgrade to Pro to use the calendar.'; return; }
    const content = q('cal-content').value.trim();
    if (!content) { q('cal-status').textContent = 'Enter some content first.'; return; }
    const date = q('cal-date').value || todayStr();
    const platform = q('cal-platform').value;
    const editing = el.querySelector('[data-editing]');
    if (editing && editing.dataset.editing) {
      await api.updateCalendar(Number(editing.dataset.editing), { date, platform, content });
      delete editing.dataset.editing;
      q('cal-status').textContent = 'Draft updated.';
    } else {
      await api.addCalendar({ id: null, date, platform, content, createdAt: Date.now() });
      q('cal-status').textContent = 'Draft added.';
    }
    q('cal-content').value = '';
    renderCalendar();
  });

  const tplList = q('tpl-list');
  if (tplList) api.templates().then((rows) => {
    tplList.innerHTML = rows.map((t) => '<span class="chip" data-tpl="' + esc(t.name) + '" data-text="' + esc(t.text) + '">' + esc(t.name) + '</span>').join('');
    tplList.querySelectorAll('[data-tpl]').forEach((chip) => {
      chip.addEventListener('click', async () => {
        const ok = await api.copyText(chip.dataset.text);
        status(ok ? 'Template copied (' + chip.dataset.tpl + ').' : 'Copy failed.');
      });
    });
  });

  function renderHistory() {
    const box = q('hist-list');
    if (!box) return;
    const needle = (q('hist-search').value || '').trim().toLowerCase();
    api.history().then((rows) => {
      const sorted = rows.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const filtered = needle ? sorted.filter((r) => (r.topic || '').toLowerCase().indexOf(needle) >= 0) : sorted;
      box.innerHTML = filtered.length ? '' : '<p class="empty">No history yet. Generated captions you save appear here (Pro).</p>';
      filtered.forEach((r) => {
        const item = document.createElement('div');
        item.className = 'item';
        item.innerHTML =
          '<div style="min-width:150px;"><strong>' + esc(r.topic || '') + '</strong><span class="muted small"> — ' + esc(r.tone || '') + '</span>' +
          '<p class="muted small">' + new Date(r.createdAt || Date.now()).toLocaleString() + '</p></div>' +
          '<div class="row"><button class="ghost" data-a="reuse" type="button">Reuse topic</button>' +
          '<button class="ghost btn-inline danger" data-a="del" type="button">Delete</button></div>';
        item.querySelector('[data-a="reuse"]').addEventListener('click', () => {
          q('topic').value = r.topic || '';
          status('Topic loaded from history.');
        });
        item.querySelector('[data-a="del"]').addEventListener('click', async () => {
          await api.removeCaption(r.id);
          renderHistory();
        });
        box.appendChild(item);
      });
    });
  }

  const histSearch = q('hist-search');
  if (histSearch) histSearch.addEventListener('input', renderHistory);

  refreshDaily();
  if (isPro) { renderCalendar(); renderHistory(); }
}
