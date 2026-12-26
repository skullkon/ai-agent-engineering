(() => {
  'use strict';

  const STORAGE = {
    theme: 'learn_book_theme',
    font: 'learn_book_font_v2',
    size: 'learn_book_size_v2',
    measure: 'learn_book_measure_v2',
    track: 'learn_book_track_v2',
    read: 'learn_book_read_v1',
    notes: 'learn_book_notes_v2',
    quiz: 'learn_book_quiz_v2',
    collapsedParts: 'learn_book_parts_v2',
    exp: 'learn_book_exp_v1',
    level: 'learn_book_level_v1',
  };

  const STABLE_CHAPTERS = Array.isArray(window.BOOK_CHAPTERS) ? window.BOOK_CHAPTERS : [];
  const BEGINNER_CHAPTERS = Array.isArray(window.BOOK_BEGINNER_CHAPTERS) ? window.BOOK_BEGINNER_CHAPTERS : [];
  const PRACTITIONER_CHAPTERS = Array.isArray(window.BOOK_PRACTITIONER_CHAPTERS) ? window.BOOK_PRACTITIONER_CHAPTERS : [];
  const BEGINNER_SEARCH_SUGGESTIONS = ['токен', 'галлюцинации', 'рабочий стол', 'RAG', 'MCP', 'бриф', 'безопасность', 'вкус'];
  const PRACTITIONER_SEARCH_SUGGESTIONS = ['внимание', 'кэш', 'конвейер', 'RAG', 'MCP', 'контекст', 'evals', 'безопасность'];
  const EXP_BUNDLE = window.BOOK_EXPERIMENTAL || { count: 0, changelog: { summary: '', entries: [] }, chapters: {} };
  const EXP_CHAPTERS_MAP = EXP_BUNDLE.chapters || {};
  const INTERACTIVE = window.BOOK_INTERACTIVE || { TRACKS: [], SEARCH_SUGGESTIONS: [], LABS: {}, SELF_CHECKS: {} };
  const TRACKS = INTERACTIVE.TRACKS.length
    ? INTERACTIVE.TRACKS
    : [{ id: 'all', label: 'Все', title: 'Все главы', chapters: null }];

  function hasExpChapter(slug) {
    return Object.prototype.hasOwnProperty.call(EXP_CHAPTERS_MAP, slug);
  }

  function getActiveChapters() {
    if (activeLevel === 'beginner') return BEGINNER_CHAPTERS;
    if (activeLevel === 'practitioner') return PRACTITIONER_CHAPTERS;
    if (!experimentalMode) return STABLE_CHAPTERS;
    return STABLE_CHAPTERS.map(ch => hasExpChapter(ch.slug) ? EXP_CHAPTERS_MAP[ch.slug] : ch);
  }

  function findLevelForSlug(slug) {
    if (BEGINNER_CHAPTERS.some(c => c.slug === slug)) return 'beginner';
    if (PRACTITIONER_CHAPTERS.some(c => c.slug === slug)) return 'practitioner';
    if (STABLE_CHAPTERS.some(c => c.slug === slug)) return 'senior';
    return null;
  }

  function getExpCount() {
    return Object.keys(EXP_CHAPTERS_MAP).length;
  }

  // Authored uniform-stroke inline SVGs (no Unicode glyphs or emoji)
  const SVG = {
    moon: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"></path></svg>',
    sun: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><line x1="12" y1="2" x2="12" y2="5"></line><line x1="12" y1="19" x2="12" y2="22"></line><line x1="4.9" y1="4.9" x2="7" y2="7"></line><line x1="17" y1="17" x2="19.1" y2="19.1"></line><line x1="2" y1="12" x2="5" y2="12"></line><line x1="19" y1="12" x2="22" y2="12"></line><line x1="4.9" y1="19.1" x2="7" y2="17"></line><line x1="17" y1="7" x2="19.1" y2="4.9"></line></svg>',
    check: '<svg class="nav-done-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5 12.5 10 17.5 19 7.5"></polyline></svg>',
    chevron: '<svg class="nav-part-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>',
    zoom: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>',
    copy: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15V6a2 2 0 0 1 2-2h9"></path></svg>',
    note: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="10" x2="12" y2="16"></line><line x1="12" y1="7" x2="12.01" y2="7"></line></svg>',
    tip: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polyline points="8.5 12.5 11 15 15.5 9.5"></polyline></svg>',
    important: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9Z"></path><line x1="12" y1="8" x2="12" y2="13"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>',
    warning: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9L2.2 18a2 2 0 0 0 1.7 3h16.2a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"></path><line x1="12" y1="9" x2="12" y2="13.5"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>',
    caution: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="7.9 2 16.1 2 22 7.9 22 16.1 16.1 22 7.9 22 2 16.1 2 7.9 7.9 2"></polygon><line x1="12" y1="8" x2="12" y2="12.5"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>',
  };

  const ALERT_META = {
    NOTE: { label: 'Заметка', icon: SVG.note },
    TIP: { label: 'Совет', icon: SVG.tip },
    IMPORTANT: { label: 'Важно', icon: SVG.important },
    WARNING: { label: 'Внимание', icon: SVG.warning },
    CAUTION: { label: 'Осторожно', icon: SVG.caution },
  };

  // Safe localStorage helpers
  const readJson = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };
  const writeJson = (key, val) => {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ }
  };
  const readStr = (key, fallback) => {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  };
  const writeStr = (key, val) => {
    try { localStorage.setItem(key, val); } catch { /* ignore */ }
  };

  // App state
  let currentChapter = null;
  let activeTrackId = readStr(STORAGE.track, 'all');
  if (!TRACKS.some(t => t.id === activeTrackId)) activeTrackId = 'all';

  let readSet = new Set(Array.isArray(readJson(STORAGE.read, [])) ? readJson(STORAGE.read, []) : []);
  let notesMap = readJson(STORAGE.notes, {});
  let quizMap = readJson(STORAGE.quiz, {});
  let collapsedParts = new Set(Array.isArray(readJson(STORAGE.collapsedParts, [])) ? readJson(STORAGE.collapsedParts, []) : []);

  const urlParams = new URLSearchParams(location.search);
  const urlLevel = urlParams.get('level');
  const savedLevel = readStr(STORAGE.level, 'senior');
  let activeLevel = (urlLevel === 'beginner' || urlLevel === 'practitioner' || urlLevel === 'senior')
    ? urlLevel
    : ((savedLevel === 'beginner' || savedLevel === 'practitioner') ? savedLevel : 'senior');

  const urlExp = urlParams.get('exp');
  let experimentalMode = urlExp === '1'
    ? true
    : (urlExp === '0' ? false : readStr(STORAGE.exp, '0') === '1');

  let scrollObserver = null;
  let mermaidCounter = 0;
  let searchSelectedIndex = -1;
  let searchItemsCache = [];
  let toastTimer = null;
  let lastTriggerEl = null;
  let lbZoom = 1;
  let lbBaseWidth = 0;

  // DOM references
  const $sidebar = document.getElementById('sidebar');
  const $sidebarToggle = document.getElementById('sidebar-toggle');
  const $sidebarClose = document.getElementById('sidebar-close');
  const $backdrop = document.getElementById('sidebar-backdrop');
  const $breadcrumbPart = document.getElementById('breadcrumb-part');
  const $breadcrumbChapter = document.getElementById('breadcrumb-chapter');
  const $scrollProgress = document.getElementById('scroll-progress');

  const $trackPills = document.getElementById('track-pills');
  const $progressLabel = document.getElementById('progress-label');
  const $progressText = document.getElementById('progress-text');
  const $progressBar = document.getElementById('progress-bar');
  const $progressFill = document.getElementById('progress-fill');
  const $nav = document.getElementById('chapter-nav');
  const $exportNotesBtn = document.getElementById('export-notes-btn');
  const $notesCountBadge = document.getElementById('notes-count-badge');

  const $metaBar = document.getElementById('chapter-meta-bar');
  const $metaItems = document.getElementById('chapter-meta-items');
  const $metaJumps = document.getElementById('chapter-meta-jumps');
  const $article = document.getElementById('article-content');

  const $labSection = document.getElementById('lab-section');
  const $labHeading = document.getElementById('lab-heading');
  const $labSubtitle = document.getElementById('lab-subtitle');
  const $labBody = document.getElementById('lab-body');

  const $selfCheckSection = document.getElementById('selfcheck-section');
  const $selfCheckScore = document.getElementById('selfcheck-score');
  const $selfCheckList = document.getElementById('selfcheck-list');

  const $notesSection = document.getElementById('notes-section');
  const $notesInput = document.getElementById('chapter-notes-input');
  const $notesStatus = document.getElementById('notes-status');
  const $notesEmptyHint = document.getElementById('notes-empty-hint');

  const $footer = document.getElementById('chapter-footer');
  const $readCheckbox = document.getElementById('mark-read-checkbox');
  const $footerTrackHint = document.getElementById('footer-track-hint');
  const $pagerPrev = document.getElementById('pager-prev');
  const $pagerNext = document.getElementById('pager-next');
  const $tocNav = document.getElementById('toc-nav');

  const $prefsToggle = document.getElementById('prefs-toggle');
  const $prefsPopover = document.getElementById('prefs-popover');
  const $focusToggle = document.getElementById('focus-mode-toggle');
  const $themeToggle = document.getElementById('theme-toggle');
  const $themeIconSlot = document.getElementById('theme-icon-slot');
  const $themeLabel = document.getElementById('theme-label');

  const $searchOpenBtn = document.getElementById('search-open-btn');
  const $expToggle = document.getElementById('exp-toggle');
  const $expBanner = document.getElementById('exp-banner');
  const $beginnerBanner = document.getElementById('beginner-banner');
  const $levelBannerTitle = document.getElementById('level-banner-title');
  const $levelBannerDesc = document.getElementById('level-banner-desc');
  const $beginnerToSeniorBtn = document.getElementById('beginner-to-senior-btn');
  const $trackSection = document.getElementById('track-section');
  const $brandColophon = document.getElementById('brand-colophon');
  const $brandSub = document.getElementById('brand-sub');
  const $sidebarBrandLink = document.getElementById('sidebar-brand-link');
  const $expBannerTitle = document.getElementById('exp-banner-title');
  const $expBannerDesc = document.getElementById('exp-banner-desc');
  const $expChangelogBtn = document.getElementById('exp-changelog-btn');
  const $expExitBtn = document.getElementById('exp-exit-btn');
  const $expDialog = document.getElementById('exp-dialog');
  const $expDialogClose = document.getElementById('exp-dialog-close');
  const $expDialogBody = document.getElementById('exp-dialog-body');
  const $searchDialog = document.getElementById('search-dialog');
  const $searchCloseBtn = document.getElementById('search-close-btn');
  const $searchInput = document.getElementById('search-input');
  const $searchBody = document.getElementById('search-dialog-body');

  const $lightboxDialog = document.getElementById('lightbox-dialog');
  const $lightboxCaption = document.getElementById('lightbox-caption');
  const $lightboxClose = document.getElementById('lightbox-close');
  const $lightboxBody = document.getElementById('lightbox-body');
  const $lbZoomIn = document.getElementById('lb-zoom-in');
  const $lbZoomOut = document.getElementById('lb-zoom-out');
  const $lbZoomReset = document.getElementById('lb-zoom-reset');
  const $lbZoomVal = document.getElementById('lb-zoom-val');
  const $toast = document.getElementById('status-toast');

  function showToast(msg) {
    $toast.textContent = msg;
    $toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $toast.hidden = true; }, 2200);
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function getActiveTrack() {
    return TRACKS.find(t => t.id === activeTrackId) || TRACKS[0];
  }

  function getVisibleChapters() {
    const all = getActiveChapters();
    if (activeLevel !== 'senior') return all;
    const tr = getActiveTrack();
    if (!tr.chapters) return all;
    const set = new Set(tr.chapters);
    return all.filter(c => set.has(c.id));
  }

  function updateLevelUI() {
    const isBeg = activeLevel === 'beginner';
    const isPrac = activeLevel === 'practitioner';
    const isSenior = activeLevel === 'senior';
    document.documentElement.setAttribute('data-level', activeLevel);
    document.querySelectorAll('[data-level-btn]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.getAttribute('data-level-btn') === activeLevel));
    });
    if (isBeg) {
      $brandColophon.textContent = 'ГИД БЕЗ КОДА · 9 ГЛАВ';
      $brandSub.textContent = 'Понятный гид по ИИ без кода';
      $sidebarBrandLink.href = '#b00-start';
      $levelBannerTitle.textContent = 'Версия «Новичкам»';
      $levelBannerDesc.textContent = '9 глав простым языком без кода и формул. Хочется больше глубины? Попробуйте «Практик» или Senior.';
      $searchInput.placeholder = 'Искать по 9 главам для новичков (например: токен, RAG, MCP)...';
    } else if (isPrac) {
      $brandColophon.textContent = 'АРХИТЕКТУРА БЕЗ КОДА · 12 ГЛАВ';
      $brandSub.textContent = 'Глубокий гид практика без кода';
      $sidebarBrandLink.href = '#p00-roadmap';
      $levelBannerTitle.textContent = 'Версия «Практик»';
      $levelBannerDesc.textContent = '12 глубоких глав об устройстве и архитектуре ИИ без кода и формул. Для инженерных деталей и кода доступен режим Senior.';
      $searchInput.placeholder = 'Искать по 12 главам практика (например: внимание, кэш, RAG, MCP)...';
    } else {
      $brandColophon.textContent = 'CS336 · CS329Z · CS146S';
      $brandSub.textContent = 'Учебник для Senior Backend';
      $sidebarBrandLink.href = '#00-roadmap';
      $searchInput.placeholder = 'Искать по 20 главам (например: KV-cache, MCP, pass^k)...';
    }
    $trackSection.hidden = !isSenior;
    $expToggle.hidden = !isSenior;
    $beginnerBanner.hidden = isSenior;
  }

  function setLevel(nextLevel, targetSlug) {
    const normalized = (nextLevel === 'beginner' || nextLevel === 'practitioner') ? nextLevel : 'senior';
    if (normalized === 'beginner' && BEGINNER_CHAPTERS.length === 0) {
      showToast('Главы для новичков пока не собраны');
      return;
    }
    if (normalized === 'practitioner' && PRACTITIONER_CHAPTERS.length === 0) {
      showToast('Главы для практиков пока не собраны');
      return;
    }
    activeLevel = normalized;
    writeStr(STORAGE.level, activeLevel);
    updateLevelUI();
    updateExperimentalUI();
    buildSidebar();
    const list = getActiveChapters();
    const slug = targetSlug && list.some(c => c.slug === targetSlug)
      ? targetSlug
      : (list[0] && list[0].slug) || '';
    if (slug) {
      location.hash = `#${slug}`;
      showChapter(slug);
    }
  }

  function updateExperimentalUI() {
    const expCount = getExpCount();
    $expToggle.setAttribute('aria-pressed', String(experimentalMode));
    $expToggle.title = experimentalMode
      ? 'Выключить Experimental и вернуться к стабильной версии'
      : `Включить Experimental (${expCount} черновых глав)`;

    if (activeLevel === 'senior' && experimentalMode) {
      $expBanner.hidden = false;
      const version = EXP_BUNDLE.changelog && EXP_BUNDLE.changelog.version ? ` (${EXP_BUNDLE.changelog.version})` : '';
      $expBannerTitle.textContent = `Experimental${version}: черновая редакция`;
      $expBannerDesc.textContent = expCount > 0
        ? `Активно обновлённых глав: ${expCount}. Стабильная версия не изменена и не опубликована на GitHub.`
        : 'Черновых глав пока нет. Показывается стабильная версия.';
    } else {
      $expBanner.hidden = true;
    }
  }

  function setExperimentalMode(next) {
    experimentalMode = !!next;
    writeStr(STORAGE.exp, experimentalMode ? '1' : '0');
    updateExperimentalUI();
    buildSidebar();
    if (currentChapter) showChapter(currentChapter.slug);
    showToast(experimentalMode ? 'Включён режим Experimental' : 'Включена стабильная версия');
  }

  function openExpDialog(trigger) {
    lastTriggerEl = trigger || document.activeElement;
    const log = EXP_BUNDLE.changelog || {};
    const entries = Array.isArray(log.entries) ? log.entries : [];
    let html = '';
    if (log.summary) {
      html += `<div class="exp-summary-box">${escapeHtml(log.summary)}</div>`;
    }
    if (entries.length === 0) {
      html += '<div class="state-box"><p class="state-title">Журнал изменений пуст</p><p class="state-desc">Когда появятся экспериментальные правки, они отобразятся здесь.</p></div>';
    } else {
      for (const e of entries) {
        const bullets = Array.isArray(e.changes)
          ? e.changes.map(c => `<li>${escapeHtml(c)}</li>`).join('')
          : '';
        html += `
          <div class="exp-entry">
            <div class="exp-entry-head">
              <a href="#${escapeHtml(e.slug)}" class="exp-entry-link" data-exp-jump="${escapeHtml(e.slug)}">${escapeHtml(e.title || e.slug)}</a>
            </div>
            <ul>${bullets}</ul>
          </div>
        `;
      }
    }
    $expDialogBody.innerHTML = html;
    $expDialogBody.querySelectorAll('[data-exp-jump]').forEach(a => {
      a.addEventListener('click', () => {
        if ($expDialog.open) $expDialog.close();
      });
    });
    if (typeof $expDialog.showModal === 'function') {
      if (!$expDialog.open) $expDialog.showModal();
    } else {
      $expDialog.setAttribute('open', '');
    }
  }

  function closeExpDialog() {
    if ($expDialog.open) $expDialog.close();
    if (lastTriggerEl && typeof lastTriggerEl.focus === 'function') lastTriggerEl.focus();
  }

  // ===================================================================
  // Theme & Reader Preferences
  // ===================================================================

  function initPreferences() {
    const savedTheme = readStr(STORAGE.theme, '');
    const theme = (savedTheme === 'dark' || savedTheme === 'light') ? savedTheme : 'light';
    applyTheme(theme, false);

    applyFont(readStr(STORAGE.font, 'serif'));
    applySize(readStr(STORAGE.size, 'md'));
    applyMeasure(readStr(STORAGE.measure, 'normal'));
  }

  function applyTheme(theme, rerenderMermaid = true) {
    document.documentElement.setAttribute('data-theme', theme);
    writeStr(STORAGE.theme, theme);

    const lightSheet = document.getElementById('hljs-theme-light');
    const darkSheet = document.getElementById('hljs-theme-dark');
    if (lightSheet && darkSheet) {
      lightSheet.disabled = theme === 'dark';
      darkSheet.disabled = theme !== 'dark';
    }

    $themeIconSlot.innerHTML = theme === 'dark' ? SVG.sun : SVG.moon;
    $themeLabel.textContent = theme === 'dark' ? 'Светлая' : 'Тёмная';

    if (window.mermaid) {
      window.mermaid.initialize({
        startOnLoad: false,
        theme: theme === 'dark' ? 'dark' : 'neutral',
        securityLevel: 'loose',
        flowchart: { useMaxWidth: true, htmlLabels: true, curve: 'basis' },
        themeVariables: { fontSize: '14px', fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, sans-serif' },
        fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, sans-serif',
      });
    }

    if (rerenderMermaid && currentChapter) {
      renderMermaidDiagrams();
    }
  }

  function applyFont(font) {
    const val = font === 'sans' ? 'sans' : 'serif';
    document.documentElement.setAttribute('data-font', val);
    writeStr(STORAGE.font, val);
    document.querySelectorAll('[data-pref-font]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-pref-font') === val);
    });
  }

  function applySize(size) {
    const val = ['sm', 'md', 'lg'].includes(size) ? size : 'md';
    document.documentElement.setAttribute('data-size', val);
    writeStr(STORAGE.size, val);
    document.querySelectorAll('[data-pref-size]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-pref-size') === val);
    });
  }

  function applyMeasure(measure) {
    const val = measure === 'wide' ? 'wide' : 'normal';
    document.documentElement.setAttribute('data-measure', val);
    writeStr(STORAGE.measure, val);
    document.querySelectorAll('[data-pref-measure]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-pref-measure') === val);
    });
  }

  function toggleFocusMode(forceState) {
    const next = typeof forceState === 'boolean' ? forceState : !document.body.classList.contains('focus-mode');
    document.body.classList.toggle('focus-mode', next);
    $focusToggle.checked = next;
    $sidebarToggle.setAttribute('aria-expanded', String(!next && !document.body.classList.contains('sidebar-collapsed')));
  }

  // ===================================================================
  // Sidebar, Track Filters & Progress
  // ===================================================================

  function isMobileViewport() {
    return window.matchMedia('(max-width: 860px)').matches;
  }

  function closeMobileSidebar() {
    $sidebar.classList.remove('mobile-open');
    $backdrop.classList.remove('open');
    if (isMobileViewport()) {
      $sidebarToggle.setAttribute('aria-expanded', 'false');
    }
  }

  function toggleSidebar() {
    if (isMobileViewport()) {
      const opening = !$sidebar.classList.contains('mobile-open');
      $sidebar.classList.toggle('mobile-open', opening);
      $backdrop.classList.toggle('open', opening);
      $sidebarToggle.setAttribute('aria-expanded', String(opening));
    } else {
      if (document.body.classList.contains('focus-mode')) {
        toggleFocusMode(false);
        document.body.classList.remove('sidebar-collapsed');
      } else {
        const collapsed = document.body.classList.toggle('sidebar-collapsed');
        $sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
      }
    }
  }

  function buildTrackPills() {
    $trackPills.innerHTML = '';
    for (const tr of TRACKS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'track-btn';
      btn.title = tr.title;
      btn.textContent = tr.label;
      btn.classList.toggle('active', tr.id === activeTrackId);
      btn.addEventListener('click', () => {
        activeTrackId = tr.id;
        writeStr(STORAGE.track, tr.id);
        buildTrackPills();
        buildSidebar();
        updatePager();
      });
      $trackPills.appendChild(btn);
    }
  }

  function updateProgress() {
    const visible = getVisibleChapters();
    const total = visible.length || 1;
    const done = visible.filter(c => readSet.has(c.slug)).length;
    const tr = getActiveTrack();
    $progressLabel.textContent = activeLevel === 'beginner'
      ? 'Прочитано (Новичкам)'
      : (activeLevel === 'practitioner'
        ? 'Прочитано (Практик)'
        : (tr.id === 'all' ? 'Прочитано' : `Маршрут «${tr.label}»`));
    $progressText.textContent = `${done} / ${visible.length}`;
    $progressBar.setAttribute('aria-valuemax', String(visible.length));
    $progressBar.setAttribute('aria-valuenow', String(done));
    $progressFill.style.width = `${Math.round((done / total) * 100)}%`;

    $nav.querySelectorAll('.nav-link').forEach(link => {
      const slug = link.getAttribute('data-slug');
      const hasIcon = link.querySelector('.nav-done-icon');
      if (readSet.has(slug) && !hasIcon) {
        link.insertAdjacentHTML('beforeend', SVG.check);
      } else if (!readSet.has(slug) && hasIcon) {
        hasIcon.remove();
      }
    });
  }

  function updateNotesBadge() {
    const count = Object.values(notesMap).filter(v => String(v || '').trim().length > 0).length;
    $notesCountBadge.textContent = String(count);
    $exportNotesBtn.disabled = count === 0;
    $exportNotesBtn.title = count === 0
      ? 'Добавьте хотя бы одну заметку к главе'
      : `Скачать Markdown-файл с заметками (${count})`;
  }

  function buildSidebar() {
    $nav.innerHTML = '';
    const visible = getVisibleChapters();
    const groups = new Map();

    for (const ch of visible) {
      const key = `${ch.partId}|${ch.partLabel}`;
      if (!groups.has(key)) groups.set(key, { key, label: ch.partLabel, items: [] });
      groups.get(key).items.push(ch);
    }

    for (const group of groups.values()) {
      const wrap = document.createElement('div');
      wrap.className = 'nav-part';
      const isCollapsed = activeTrackId === 'all' && collapsedParts.has(group.key);
      if (isCollapsed) wrap.classList.add('collapsed');

      const headerBtn = document.createElement('button');
      headerBtn.type = 'button';
      headerBtn.className = 'nav-part-toggle';
      headerBtn.setAttribute('aria-expanded', String(!isCollapsed));
      headerBtn.innerHTML = `<span>${escapeHtml(group.label)}</span>${SVG.chevron}`;
      headerBtn.addEventListener('click', () => {
        const nowCollapsed = wrap.classList.toggle('collapsed');
        headerBtn.setAttribute('aria-expanded', String(!nowCollapsed));
        if (nowCollapsed) collapsedParts.add(group.key);
        else collapsedParts.delete(group.key);
        writeJson(STORAGE.collapsedParts, [...collapsedParts]);
      });
      wrap.appendChild(headerBtn);

      const list = document.createElement('div');
      list.className = 'nav-part-list';

      for (const ch of group.items) {
        const a = document.createElement('a');
        a.className = 'nav-link';
        a.href = `#${ch.slug}`;
        a.setAttribute('data-slug', ch.slug);
        if (currentChapter && currentChapter.slug === ch.slug) a.classList.add('active');

        const num = document.createElement('span');
        num.className = 'nav-num';
        num.textContent = ch.id;

        const txt = document.createElement('span');
        txt.className = 'nav-text';
        txt.textContent = ch.title.replace(/^Глава\s+\d+\.\s*/i, '');

        a.appendChild(num);
        a.appendChild(txt);
        if (experimentalMode && hasExpChapter(ch.slug)) {
          const badge = document.createElement('span');
          badge.className = 'nav-exp-tag';
          badge.textContent = 'exp';
          badge.title = 'Экспериментальная редакция';
          a.appendChild(badge);
        }
        if (readSet.has(ch.slug)) a.insertAdjacentHTML('beforeend', SVG.check);
        a.addEventListener('click', () => closeMobileSidebar());
        list.appendChild(a);
      }

      wrap.appendChild(list);
      $nav.appendChild(wrap);
    }

    updateProgress();
  }

  // ===================================================================
  // Markdown + KaTeX + Mermaid Rendering
  // ===================================================================

  function slugifyHeading(text) {
    return text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 64) || 'section';
  }

  function renderMarkdownWithMath(rawMd) {
    let md = rawMd.replace(/\(\.\.\/assets\/images\//g, '(assets/images/');

    const codePlaceholders = [];
    md = md.replace(/```[\s\S]*?```/g, match => {
      const idx = codePlaceholders.push(match) - 1;
      return `@@CODEBLOCK_${idx}@@`;
    });
    md = md.replace(/`[^`\n]+`/g, match => {
      const idx = codePlaceholders.push(match) - 1;
      return `@@INLINECODE_${idx}@@`;
    });

    const mathPlaceholders = [];
    md = md.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => {
      const idx = mathPlaceholders.push({ tex: tex.trim(), display: true }) - 1;
      return `\n@@MATH_${idx}@@\n`;
    });
    md = md.replace(/(^|[^\\$])\$([^\s$\n](?:[^$\n]*?[^\s$\n])?)\$(?!\d)/g, (full, pre, tex) => {
      const idx = mathPlaceholders.push({ tex: tex.trim(), display: false }) - 1;
      return `${pre}@@MATH_${idx}@@`;
    });

    // Escape isolated single tildes (~) in prose before restoring code blocks so "~3 MB ... ~1000" never becomes <del> strikethrough
    md = md.replace(/(?<!~)~(?!~)/g, '&#126;');

    md = md.replace(/@@CODEBLOCK_(\d+)@@/g, (_, i) => codePlaceholders[Number(i)]);
    md = md.replace(/@@INLINECODE_(\d+)@@/g, (_, i) => codePlaceholders[Number(i)]);

    marked.setOptions({ gfm: true, breaks: false });
    let html = marked.parse(md);

    html = html.replace(/@@MATH_(\d+)@@/g, (_, i) => {
      const entry = mathPlaceholders[Number(i)];
      if (!entry) return '';
      if (!window.katex) {
        return entry.display ? `<pre>${escapeHtml(entry.tex)}</pre>` : `<code>${escapeHtml(entry.tex)}</code>`;
      }
      try {
        return window.katex.renderToString(entry.tex, {
          displayMode: entry.display,
          throwOnError: false,
          strict: false,
        });
      } catch {
        return escapeHtml(entry.tex);
      }
    });

    return html;
  }

  function enhanceDom() {
    // Internal links to chapters
    $article.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href') || '';
      const m = href.match(/^(?:\.\/|chapters\/)?([bp]?\d{2}-[a-z0-9-]+)\.md(#.*)?$/i);
      if (m) {
        a.setAttribute('href', `#${m[1]}`);
      } else if (/^https?:\/\//i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    });

    // GitHub-style alerts -> Full-border tinted callouts with authored SVG icon (no side stripe)
    $article.querySelectorAll('blockquote').forEach(bq => {
      const firstP = bq.querySelector('p');
      if (!firstP) return;
      const m = firstP.innerHTML.match(/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br\s*\/?>|\n)?/i);
      if (!m) return;
      const type = m[1].toUpperCase();
      firstP.innerHTML = firstP.innerHTML.slice(m[0].length).trim();
      if (!firstP.innerHTML) firstP.remove();

      const meta = ALERT_META[type] || ALERT_META.NOTE;
      const box = document.createElement('div');
      box.className = `callout callout-${type.toLowerCase()}`;
      const head = document.createElement('div');
      head.className = 'callout-head';
      head.innerHTML = `${meta.icon}<span>${meta.label}</span>`;
      box.appendChild(head);
      while (bq.firstChild) box.appendChild(bq.firstChild);
      bq.replaceWith(box);
    });

    // Wrap tables
    $article.querySelectorAll('table').forEach(tbl => {
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      tbl.parentNode.insertBefore(wrap, tbl);
      wrap.appendChild(tbl);
    });

    // Code blocks & Mermaid containers
    $article.querySelectorAll('pre > code').forEach(codeEl => {
      const pre = codeEl.parentElement;
      const cls = codeEl.className || '';
      const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
      const lang = langMatch ? langMatch[1].toLowerCase() : 'text';

      if (lang === 'mermaid') {
        const src = codeEl.textContent;
        const wrap = document.createElement('div');
        wrap.className = 'mermaid-wrap';
        wrap.setAttribute('data-mermaid-src', src);

        const zoomBtn = document.createElement('button');
        zoomBtn.type = 'button';
        zoomBtn.className = 'zoom-trigger';
        zoomBtn.setAttribute('aria-label', 'Увеличить диаграмму');
        zoomBtn.innerHTML = `${SVG.zoom}<span>Увеличить</span>`;
        zoomBtn.addEventListener('click', () => {
          openMermaidLightbox(src, 'Диаграмма', zoomBtn);
        });

        const canvas = document.createElement('div');
        canvas.className = 'mermaid-canvas';
        canvas.title = 'Нажмите, чтобы открыть схему в крупном масштабе';
        canvas.addEventListener('click', () => {
          openMermaidLightbox(src, 'Диаграмма', zoomBtn);
        });
        wrap.appendChild(zoomBtn);
        wrap.appendChild(canvas);
        pre.replaceWith(wrap);
        return;
      }

      if (window.hljs) {
        try { window.hljs.highlightElement(codeEl); } catch { /* ignore */ }
      }

      const wrap = document.createElement('div');
      wrap.className = 'code-block-wrap';
      pre.parentNode.insertBefore(wrap, pre);

      const header = document.createElement('div');
      header.className = 'code-header';
      const langEl = document.createElement('span');
      langEl.className = 'code-lang';
      langEl.textContent = lang;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'copy-btn';
      copyBtn.innerHTML = `${SVG.copy}<span>Копировать</span>`;
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(codeEl.textContent || '').then(() => {
          copyBtn.querySelector('span').textContent = 'Скопировано';
          showToast('Код скопирован в буфер обмена');
          setTimeout(() => { copyBtn.querySelector('span').textContent = 'Копировать'; }, 1600);
        }).catch(() => {
          showToast('Не удалось скопировать код');
        });
      });

      header.appendChild(langEl);
      header.appendChild(copyBtn);
      wrap.appendChild(header);
      wrap.appendChild(pre);

      // Collapse very tall code listings (> 55 lines) so prose stays scannable
      const lineCount = (codeEl.textContent || '').split('\n').length;
      if (lineCount > 55) {
        wrap.classList.add('is-long', 'is-collapsed');
        const expandBtn = document.createElement('button');
        expandBtn.type = 'button';
        expandBtn.className = 'code-expand-btn';
        expandBtn.textContent = `Показать полный код (${lineCount} строк)`;
        expandBtn.addEventListener('click', () => {
          const collapsed = wrap.classList.toggle('is-collapsed');
          expandBtn.textContent = collapsed
            ? `Показать полный код (${lineCount} строк)`
            : 'Свернуть код';
        });
        wrap.appendChild(expandBtn);
      }
    });

    // Enhance chapter illustrations with intrinsic aspect-ratio and accessible zoom button
    $article.querySelectorAll('img').forEach((img, idx) => {
      img.width = 1376;
      img.height = 768;
      if (idx === 0) img.setAttribute('fetchpriority', 'high');
      else img.loading = 'lazy';

      const parentP = img.parentElement;
      const fig = document.createElement('figure');
      fig.className = 'figure-wrap';
      const frame = document.createElement('div');
      frame.className = 'figure-frame';

      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'zoom-trigger';
      zoomBtn.setAttribute('aria-label', `Увеличить иллюстрацию: ${img.alt || 'схема'}`);
      zoomBtn.innerHTML = `${SVG.zoom}<span>Увеличить</span>`;
      zoomBtn.addEventListener('click', () => {
        openImageLightbox(img.src, img.alt || 'Иллюстрация', zoomBtn);
      });
      img.title = 'Нажмите, чтобы открыть иллюстрацию в крупном масштабе';
      img.addEventListener('click', () => {
        openImageLightbox(img.src, img.alt || 'Иллюстрация', zoomBtn);
      });

      parentP.parentNode.insertBefore(fig, parentP);
      frame.appendChild(img);
      frame.appendChild(zoomBtn);
      fig.appendChild(frame);

      // Absorb trailing single-italic caption paragraph if present
      const nextP = fig.nextElementSibling;
      if (nextP && nextP.tagName === 'P' && nextP.children.length === 1 && nextP.firstElementChild.tagName === 'EM' && nextP.textContent.trim() === nextP.firstElementChild.textContent.trim()) {
        const cap = document.createElement('figcaption');
        cap.className = 'figure-caption';
        cap.textContent = nextP.textContent.trim();
        fig.appendChild(cap);
        nextP.remove();
      } else if (img.alt) {
        const cap = document.createElement('figcaption');
        cap.className = 'figure-caption';
        cap.textContent = img.alt;
        fig.appendChild(cap);
      }

      if (!parentP.textContent.trim() && parentP.children.length === 0) {
        parentP.remove();
      }
    });
  }

  async function renderMermaidDiagrams() {
    if (!window.mermaid) return;
    const nodes = [...$article.querySelectorAll('.mermaid-wrap[data-mermaid-src]')];
    for (const node of nodes) {
      const src = node.getAttribute('data-mermaid-src');
      const canvas = node.querySelector('.mermaid-canvas');
      if (!canvas) continue;
      const id = `mmd-${++mermaidCounter}`;
      try {
        const { svg } = await window.mermaid.render(id, src);
        canvas.innerHTML = svg;
      } catch (err) {
        canvas.innerHTML = `<div class="state-box is-error"><p class="state-title">Ошибка рендера Mermaid</p><p class="state-desc">${escapeHtml(String(err.message || err))}</p></div>`;
      }
    }
  }

  // ===================================================================
  // Interactive Lab, Self-Check & Notes
  // ===================================================================

  function mountInteractiveLab(slug) {
    const lab = INTERACTIVE.LABS[slug];
    if (!lab) {
      $labSection.hidden = true;
      $labBody.innerHTML = '';
      return false;
    }
    $labHeading.textContent = lab.title;
    $labSubtitle.textContent = lab.subtitle;
    $labBody.innerHTML = '';
    lab.mount($labBody);
    $labSection.hidden = false;
    return true;
  }

  function mountSelfChecks(slug) {
    const items = INTERACTIVE.SELF_CHECKS[slug];
    if (!Array.isArray(items) || items.length === 0) {
      $selfCheckSection.hidden = true;
      $selfCheckList.innerHTML = '';
      return false;
    }

    const saved = quizMap[slug] || {};
    function updateScore() {
      let correct = 0;
      items.forEach((item, i) => {
        if (saved[i] === item.answer) correct++;
      });
      $selfCheckScore.textContent = `${correct} / ${items.length}`;
    }

    $selfCheckList.innerHTML = '';
    items.forEach((item, qIdx) => {
      const card = document.createElement('div');
      card.className = 'quiz-card';
      const qEl = document.createElement('p');
      qEl.className = 'quiz-q';
      qEl.textContent = `${qIdx + 1}. ${item.q}`;
      card.appendChild(qEl);

      const optsWrap = document.createElement('div');
      optsWrap.className = 'quiz-options';
      const explainEl = document.createElement('p');
      explainEl.className = 'quiz-explain';
      explainEl.hidden = saved[qIdx] === undefined;
      if (!explainEl.hidden) explainEl.textContent = item.explain;

      item.options.forEach((optText, oIdx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'quiz-opt';
        btn.textContent = optText;
        if (saved[qIdx] !== undefined) {
          if (oIdx === item.answer) btn.classList.add('is-correct');
          else if (oIdx === saved[qIdx]) btn.classList.add('is-wrong');
        }
        btn.addEventListener('click', () => {
          saved[qIdx] = oIdx;
          quizMap[slug] = saved;
          writeJson(STORAGE.quiz, quizMap);
          [...optsWrap.children].forEach((b, idx) => {
            b.classList.remove('is-correct', 'is-wrong');
            if (idx === item.answer) b.classList.add('is-correct');
            else if (idx === oIdx) b.classList.add('is-wrong');
          });
          explainEl.textContent = item.explain;
          explainEl.hidden = false;
          updateScore();
        });
        optsWrap.appendChild(btn);
      });

      card.appendChild(optsWrap);
      card.appendChild(explainEl);
      $selfCheckList.appendChild(card);
    });

    updateScore();
    $selfCheckSection.hidden = false;
    return true;
  }

  function mountNotes(slug) {
    const val = notesMap[slug] || '';
    $notesInput.value = val;
    $notesEmptyHint.hidden = val.trim().length > 0;
    $notesStatus.textContent = val.trim().length > 0 ? 'Сохранено локально' : 'Хранятся локально в браузере';
    $notesSection.hidden = false;
  }

  function exportAllNotes() {
    const allKnown = [...BEGINNER_CHAPTERS, ...PRACTITIONER_CHAPTERS, ...STABLE_CHAPTERS];
    const entries = allKnown
      .map(ch => ({ ch, text: String(notesMap[ch.slug] || '').trim() }))
      .filter(e => e.text.length > 0);
    if (entries.length === 0) return;

    const lines = ['# Личные заметки к учебнику AI & Agent Engineering', ''];
    for (const e of entries) {
      lines.push(`## ${e.ch.title}`, '', e.text, '');
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ai-agent-engineering-notes.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Экспортировано заметок: ${entries.length}`);
  }

  // ===================================================================
  // TOC, Pager & Chapter Navigation
  // ===================================================================

  function buildToc(hasLab, hasCheck) {
    $tocNav.innerHTML = '';
    if (scrollObserver) scrollObserver.disconnect();

    const headings = [...$article.querySelectorAll('h2, h3')];
    const usedIds = new Set();
    const links = [];

    for (const h of headings) {
      let id = slugifyHeading(h.textContent || '');
      let n = 2;
      while (usedIds.has(id)) id = `${slugifyHeading(h.textContent || '')}-${n++}`;
      usedIds.add(id);
      h.id = id;

      const a = document.createElement('a');
      a.href = `#${id}`;
      a.className = `toc-link depth-${h.tagName === 'H3' ? '3' : '2'}`;
      a.textContent = h.textContent;
      a.addEventListener('click', e => {
        e.preventDefault();
        h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      $tocNav.appendChild(a);
      links.push({ h, a });
    }

    if (hasLab) {
      const a = document.createElement('a');
      a.href = '#lab-section';
      a.className = 'toc-link depth-2';
      a.textContent = 'Лаборатория';
      a.addEventListener('click', e => { e.preventDefault(); $labSection.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
      $tocNav.appendChild(a);
      links.push({ h: $labSection, a });
    }
    if (hasCheck) {
      const a = document.createElement('a');
      a.href = '#selfcheck-section';
      a.className = 'toc-link depth-2';
      a.textContent = 'Проверка понимания';
      a.addEventListener('click', e => { e.preventDefault(); $selfCheckSection.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
      $tocNav.appendChild(a);
      links.push({ h: $selfCheckSection, a });
    }

    if (links.length === 0) return;

    scrollObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          links.forEach(l => l.a.classList.toggle('active', l.h === entry.target));
        }
      }
    }, { rootMargin: '-12% 0px -72% 0px', threshold: 0 });

    links.forEach(l => scrollObserver.observe(l.h));
  }

  function updatePager() {
    if (!currentChapter) return;
    const allChapters = getActiveChapters();
    const list = getVisibleChapters();
    const inTrack = list.findIndex(c => c.slug === currentChapter.slug);
    const activeList = inTrack >= 0 ? list : allChapters;
    const idx = activeList.findIndex(c => c.slug === currentChapter.slug);
    const prev = idx > 0 ? activeList[idx - 1] : null;
    const next = idx >= 0 && idx < activeList.length - 1 ? activeList[idx + 1] : null;

    const tr = getActiveTrack();
    $footerTrackHint.textContent = activeLevel === 'beginner'
      ? `Курс для новичков: глава ${currentChapter.number + 1} из ${allChapters.length}`
      : (activeLevel === 'practitioner'
        ? `Курс «Практик»: глава ${currentChapter.number + 1} из ${allChapters.length}`
        : (inTrack >= 0 && tr.id !== 'all'
          ? `Навигация по маршруту «${tr.label}»`
          : `Глава ${currentChapter.number + 1} из ${allChapters.length}`));

    if (prev) {
      $pagerPrev.hidden = false;
      $pagerPrev.href = `#${prev.slug}`;
      $pagerPrev.querySelector('.pager-title').textContent = prev.title;
    } else {
      $pagerPrev.hidden = true;
    }

    if (next) {
      $pagerNext.hidden = false;
      $pagerNext.href = `#${next.slug}`;
      $pagerNext.querySelector('.pager-title').textContent = next.title;
    } else {
      $pagerNext.hidden = true;
    }
  }

  function showChapter(slug) {
    const allChapters = getActiveChapters();
    if (allChapters.length === 0) {
      $article.innerHTML = `
        <div class="state-box is-error" role="alert">
          <p class="state-title">Главы учебника не найдены</p>
          <p class="state-desc">Файл <code>site/chapters-data.js</code> отсутствует или пуст. Запустите <code>powershell -ExecutionPolicy Bypass -File d:\\Learn\\build-html.ps1</code> и обновите страницу.</p>
        </div>
      `;
      $metaBar.hidden = true;
      $labSection.hidden = true;
      $selfCheckSection.hidden = true;
      $notesSection.hidden = true;
      $footer.hidden = true;
      return;
    }

    const idx = allChapters.findIndex(c => c.slug === slug);
    const ch = idx >= 0 ? allChapters[idx] : allChapters[0];
    currentChapter = ch;
    const isExp = experimentalMode && hasExpChapter(ch.slug);

    document.title = `${isExp ? '[EXP] ' : ''}${ch.title} | AI & Agent Engineering`;
    $breadcrumbPart.textContent = ch.partLabel;
    $breadcrumbChapter.textContent = ch.title.replace(/^Глава\s+\d+\.\s*/i, '');

    $nav.querySelectorAll('.nav-link').forEach(l => {
      const isActive = l.getAttribute('data-slug') === ch.slug;
      l.classList.toggle('active', isActive);
      if (isActive) {
        const partWrap = l.closest('.nav-part');
        if (partWrap && partWrap.classList.contains('collapsed')) {
          partWrap.classList.remove('collapsed');
          partWrap.querySelector('.nav-part-toggle')?.setAttribute('aria-expanded', 'true');
        }
      }
    });

    $article.innerHTML = renderMarkdownWithMath(ch.markdown);
    enhanceDom();
    renderMermaidDiagrams();

    const hasLab = mountInteractiveLab(ch.slug);
    const hasCheck = mountSelfChecks(ch.slug);
    mountNotes(ch.slug);

    // Chapter meta bar
    $metaItems.innerHTML = `
      <span>${escapeHtml(ch.partLabel)}</span>
      <span class="meta-sep" aria-hidden="true">|</span>
      <span class="mono-val">~${ch.readMinutes} мин</span>
      <span class="meta-sep" aria-hidden="true">|</span>
      <span class="mono-val">${ch.wordCount.toLocaleString('ru-RU')} слов</span>
    `;
    $metaJumps.innerHTML = '';
    if (hasLab) {
      const a = document.createElement('a');
      a.className = 'meta-jump-link';
      a.href = '#lab-section';
      a.textContent = 'К лаборатории';
      a.addEventListener('click', e => { e.preventDefault(); $labSection.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
      $metaJumps.appendChild(a);
    }
    if (hasCheck) {
      const a = document.createElement('a');
      a.className = 'meta-jump-link';
      a.href = '#selfcheck-section';
      a.textContent = 'Проверка знаний';
      a.addEventListener('click', e => { e.preventDefault(); $selfCheckSection.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
      $metaJumps.appendChild(a);
    }
    $metaBar.hidden = false;
    $footer.hidden = false;
    $readCheckbox.checked = readSet.has(ch.slug);

    buildToc(hasLab, hasCheck);
    updatePager();
    updateScrollProgress();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function updateScrollProgress() {
    const doc = document.documentElement;
    const max = doc.scrollHeight - window.innerHeight;
    const pct = max > 0 ? Math.min(100, Math.max(0, (window.scrollY / max) * 100)) : 0;
    $scrollProgress.style.width = `${pct.toFixed(1)}%`;
  }

  // ===================================================================
  // Search Command Palette (<dialog>)
  // ===================================================================

  function openSearchDialog(trigger) {
    lastTriggerEl = trigger || document.activeElement;
    if (typeof $searchDialog.showModal === 'function') {
      if (!$searchDialog.open) $searchDialog.showModal();
    } else {
      $searchDialog.setAttribute('open', '');
    }
    $searchInput.focus();
    renderSearchResults($searchInput.value);
  }

  function closeSearchDialog() {
    if ($searchDialog.open) $searchDialog.close();
    if (lastTriggerEl && typeof lastTriggerEl.focus === 'function') lastTriggerEl.focus();
  }

  function renderSearchResults(query) {
    const q = query.trim();
    searchSelectedIndex = -1;
    searchItemsCache = [];
    $searchBody.innerHTML = '';

    if (q.length < 2) {
      const lbl = document.createElement('div');
      lbl.className = 'search-chips-label';
      lbl.textContent = 'Популярные темы';
      $searchBody.appendChild(lbl);

      const chips = document.createElement('div');
      chips.className = 'search-chips';
      const suggestions = activeLevel === 'beginner'
        ? BEGINNER_SEARCH_SUGGESTIONS
        : (activeLevel === 'practitioner' ? PRACTITIONER_SEARCH_SUGGESTIONS : INTERACTIVE.SEARCH_SUGGESTIONS);
      for (const term of suggestions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'search-chip';
        btn.textContent = term;
        btn.addEventListener('click', () => {
          $searchInput.value = term;
          renderSearchResults(term);
          $searchInput.focus();
        });
        chips.appendChild(btn);
      }
      $searchBody.appendChild(chips);
      return;
    }

    const qLower = q.toLowerCase();
    const hits = [];
    const searchChapters = getActiveChapters();

    for (const ch of searchChapters) {
      const plain = ch.markdown
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[#*_`>\[\]()]/g, ' ')
        .replace(/\s+/g, ' ');
      const titleHit = ch.title.toLowerCase().indexOf(qLower);
      const bodyHit = plain.toLowerCase().indexOf(qLower);
      if (titleHit >= 0 || bodyHit >= 0) {
        let snippet = '';
        if (bodyHit >= 0) {
          const start = Math.max(0, bodyHit - 46);
          const end = Math.min(plain.length, bodyHit + q.length + 86);
          snippet = (start > 0 ? '...' : '') + plain.slice(start, end).trim() + (end < plain.length ? '...' : '');
        }
        hits.push({ ch, snippet, score: titleHit >= 0 ? 0 : 1 });
      }
    }

    hits.sort((a, b) => a.score - b.score || a.ch.number - b.ch.number);
    if (hits.length === 0) {
      const emptyHint = activeLevel === 'beginner'
        ? 'Попробуйте более короткий термин, например: токен, RAG, MCP или бриф.'
        : (activeLevel === 'practitioner'
          ? 'Попробуйте более короткий термин, например: внимание, кэш, RAG, MCP или evals.'
          : 'Попробуйте более короткий термин, например: KV-cache, RAG, MCP или evals.');
      $searchBody.innerHTML = `
        <div class="state-box">
          <p class="state-title">По запросу «${escapeHtml(q)}» ничего не найдено</p>
          <p class="state-desc">${emptyHint}</p>
        </div>
      `;
      return;
    }

    const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(${esc})`, 'ig');

    hits.slice(0, 14).forEach((hit, i) => {
      const a = document.createElement('a');
      a.className = 'search-item';
      a.href = `#${hit.ch.slug}`;
      a.addEventListener('click', () => closeSearchDialog());

      const t = document.createElement('div');
      t.className = 'search-item-title';
      t.innerHTML = escapeHtml(hit.ch.title).replace(re, '<mark>$1</mark>');
      a.appendChild(t);

      if (hit.snippet) {
        const s = document.createElement('div');
        s.className = 'search-item-snippet';
        s.innerHTML = escapeHtml(hit.snippet).replace(re, '<mark>$1</mark>');
        a.appendChild(s);
      }
      if (i === 0) {
        a.classList.add('selected');
        searchSelectedIndex = 0;
      }
      searchItemsCache.push(a);
      $searchBody.appendChild(a);
    });
  }

  // ===================================================================
  // Zoom Lightbox (<dialog>) with fresh Mermaid render & zoom controls
  // ===================================================================

  function applyLightboxZoom(nextZoom) {
    lbZoom = Math.min(3.5, Math.max(0.5, Math.round(nextZoom * 100) / 100));
    $lbZoomVal.textContent = `${Math.round(lbZoom * 100)}%`;
    const target = $lightboxBody.querySelector('.lightbox-stage > svg, .lightbox-stage > img');
    if (!target || lbBaseWidth <= 0) return;
    target.style.width = `${Math.round(lbBaseWidth * lbZoom)}px`;
    target.style.height = 'auto';
  }

  function prepareLightboxStage(caption, isMermaid, trigger) {
    lastTriggerEl = trigger || document.activeElement;
    $lightboxCaption.textContent = caption;
    $lightboxBody.innerHTML = '';
    $lightboxBody.classList.toggle('is-mermaid', !!isMermaid);
    const stage = document.createElement('div');
    stage.className = 'lightbox-stage';
    $lightboxBody.appendChild(stage);
    lbZoom = 1;
    $lbZoomVal.textContent = '100%';
    if (typeof $lightboxDialog.showModal === 'function') {
      if (!$lightboxDialog.open) $lightboxDialog.showModal();
    } else {
      $lightboxDialog.setAttribute('open', '');
    }
    return stage;
  }

  function openImageLightbox(src, caption, trigger) {
    const stage = prepareLightboxStage(caption, false, trigger);
    const img = document.createElement('img');
    img.src = src;
    img.alt = caption;
    stage.appendChild(img);

    const maxFit = Math.max(320, $lightboxBody.clientWidth - 48);
    const fitWidth = () => {
      const nat = img.naturalWidth || maxFit;
      lbBaseWidth = Math.min(nat, maxFit);
      applyLightboxZoom(1);
    };
    if (img.complete) fitWidth();
    else img.addEventListener('load', fitWidth, { once: true });
  }

  async function openMermaidLightbox(src, caption, trigger) {
    const stage = prepareLightboxStage(caption, true, trigger);
    if (!window.mermaid) {
      stage.innerHTML = `<pre>${escapeHtml(src)}</pre>`;
      return;
    }
    const id = `mmd-lb-${++mermaidCounter}`;
    try {
      const { svg } = await window.mermaid.render(id, src);
      stage.innerHTML = svg;
      const svgEl = stage.querySelector('svg');
      if (svgEl) {
        svgEl.removeAttribute('style');
        svgEl.style.maxWidth = 'none';
        let natW = 900;
        const vb = svgEl.viewBox && svgEl.viewBox.baseVal;
        if (vb && vb.width > 0) {
          natW = vb.width;
        } else {
          const rect = svgEl.getBoundingClientRect();
          if (rect.width > 0) natW = rect.width;
        }
        const fitMax = Math.max(480, Math.min(1180, $lightboxBody.clientWidth - 48));
        lbBaseWidth = Math.max(fitMax * 0.85, Math.min(natW * 1.15, fitMax));
        // For very tall narrow diagrams, cap height nicely by scaling base width down
        if (vb && vb.width > 0 && vb.height > 0) {
          const maxH = Math.max(420, window.innerHeight * 0.72);
          const ratio = vb.height / vb.width;
          if (lbBaseWidth * ratio > maxH) {
            lbBaseWidth = Math.max(320, maxH / ratio);
          }
        }
        applyLightboxZoom(1);
      }
    } catch (err) {
      stage.innerHTML = `<div class="state-box is-error"><p class="state-title">Ошибка рендера схемы</p><p class="state-desc">${escapeHtml(String(err.message || err))}</p></div>`;
    }
  }

  function closeLightbox() {
    if ($lightboxDialog.open) $lightboxDialog.close();
    $lightboxBody.innerHTML = '';
    lbZoom = 1;
    lbBaseWidth = 0;
    if (lastTriggerEl && typeof lastTriggerEl.focus === 'function') lastTriggerEl.focus();
  }

  // ===================================================================
  // Init & Event Wiring
  // ===================================================================

  function init() {
    const initHashSlug = location.hash.replace(/^#/, '');
    if (initHashSlug && !urlLevel) {
      const slugLvl = findLevelForSlug(initHashSlug);
      if (slugLvl) activeLevel = slugLvl;
    }

    initPreferences();
    updateLevelUI();
    updateExperimentalUI();
    buildTrackPills();
    buildSidebar();
    updateNotesBadge();

    $sidebarToggle.addEventListener('click', toggleSidebar);
    $sidebarClose.addEventListener('click', closeMobileSidebar);
    $backdrop.addEventListener('click', closeMobileSidebar);

    document.querySelectorAll('[data-level-btn]').forEach(btn => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-level-btn');
        if (next && next !== activeLevel) setLevel(next);
        closeMobileSidebar();
      });
    });
    $beginnerToSeniorBtn.addEventListener('click', () => setLevel('senior'));

    $expToggle.addEventListener('click', () => setExperimentalMode(!experimentalMode));
    $expExitBtn.addEventListener('click', () => setExperimentalMode(false));
    $expChangelogBtn.addEventListener('click', () => openExpDialog($expChangelogBtn));
    $expDialogClose.addEventListener('click', closeExpDialog);
    $expDialog.addEventListener('click', e => { if (e.target === $expDialog) closeExpDialog(); });

    $themeToggle.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next, true);
    });

    // Reader typography popover
    $prefsToggle.addEventListener('click', e => {
      e.stopPropagation();
      const opening = $prefsPopover.hidden;
      $prefsPopover.hidden = !opening;
      $prefsToggle.setAttribute('aria-expanded', String(opening));
    });
    $prefsPopover.addEventListener('click', e => e.stopPropagation());
    document.addEventListener('click', () => {
      if (!$prefsPopover.hidden) {
        $prefsPopover.hidden = true;
        $prefsToggle.setAttribute('aria-expanded', 'false');
      }
    });

    document.querySelectorAll('[data-pref-font]').forEach(btn => {
      btn.addEventListener('click', () => applyFont(btn.getAttribute('data-pref-font')));
    });
    document.querySelectorAll('[data-pref-size]').forEach(btn => {
      btn.addEventListener('click', () => applySize(btn.getAttribute('data-pref-size')));
    });
    document.querySelectorAll('[data-pref-measure]').forEach(btn => {
      btn.addEventListener('click', () => applyMeasure(btn.getAttribute('data-pref-measure')));
    });
    $focusToggle.addEventListener('change', () => toggleFocusMode($focusToggle.checked));

    // Read status & notes
    $readCheckbox.addEventListener('change', () => {
      if (!currentChapter) return;
      if ($readCheckbox.checked) readSet.add(currentChapter.slug);
      else readSet.delete(currentChapter.slug);
      writeJson(STORAGE.read, [...readSet]);
      updateProgress();
    });

    $notesInput.addEventListener('input', () => {
      if (!currentChapter) return;
      const val = $notesInput.value;
      notesMap[currentChapter.slug] = val;
      writeJson(STORAGE.notes, notesMap);
      $notesEmptyHint.hidden = val.trim().length > 0;
      $notesStatus.textContent = val.trim().length > 0 ? 'Сохранено локально' : 'Хранятся локально в браузере';
      updateNotesBadge();
    });
    $exportNotesBtn.addEventListener('click', exportAllNotes);

    // Search dialog
    $searchOpenBtn.addEventListener('click', () => openSearchDialog($searchOpenBtn));
    $searchCloseBtn.addEventListener('click', closeSearchDialog);
    $searchDialog.addEventListener('click', e => { if (e.target === $searchDialog) closeSearchDialog(); });
    $searchInput.addEventListener('input', e => renderSearchResults(e.target.value));
    $searchInput.addEventListener('keydown', e => {
      if (searchItemsCache.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        searchSelectedIndex = (searchSelectedIndex + 1) % searchItemsCache.length;
        searchItemsCache.forEach((el, i) => el.classList.toggle('selected', i === searchSelectedIndex));
        searchItemsCache[searchSelectedIndex].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        searchSelectedIndex = (searchSelectedIndex - 1 + searchItemsCache.length) % searchItemsCache.length;
        searchItemsCache.forEach((el, i) => el.classList.toggle('selected', i === searchSelectedIndex));
        searchItemsCache[searchSelectedIndex].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && searchSelectedIndex >= 0) {
        e.preventDefault();
        searchItemsCache[searchSelectedIndex].click();
      }
    });

    // Lightbox dialog
    $lightboxClose.addEventListener('click', closeLightbox);
    $lbZoomIn.addEventListener('click', () => applyLightboxZoom(lbZoom + 0.25));
    $lbZoomOut.addEventListener('click', () => applyLightboxZoom(lbZoom - 0.25));
    $lbZoomReset.addEventListener('click', () => applyLightboxZoom(1));
    $lightboxDialog.addEventListener('click', e => { if (e.target === $lightboxDialog) closeLightbox(); });

    // Scroll progress
    window.addEventListener('scroll', updateScrollProgress, { passive: true });
    window.addEventListener('hashchange', () => {
      const slug = location.hash.replace(/^#/, '');
      if (!slug) return;
      const slugLvl = findLevelForSlug(slug);
      if (slugLvl && slugLvl !== activeLevel) {
        setLevel(slugLvl, slug);
        return;
      }
      if (getActiveChapters().some(c => c.slug === slug)) showChapter(slug);
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', e => {
      if ($lightboxDialog.open) {
        if (e.key === '+' || e.key === '=') { e.preventDefault(); applyLightboxZoom(lbZoom + 0.25); }
        else if (e.key === '-') { e.preventDefault(); applyLightboxZoom(lbZoom - 0.25); }
        else if (e.key === '0') { e.preventDefault(); applyLightboxZoom(1); }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openSearchDialog(document.activeElement);
        return;
      }
      if (e.key === 'Escape') {
        if (!$prefsPopover.hidden) {
          $prefsPopover.hidden = true;
          $prefsToggle.setAttribute('aria-expanded', 'false');
          $prefsToggle.focus();
          return;
        }
        if ($sidebar.classList.contains('mobile-open')) {
          closeMobileSidebar();
          $sidebarToggle.focus();
          return;
        }
        return;
      }
      if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
      if ($searchDialog.open || $lightboxDialog.open || $expDialog.open) return;

      if (e.key === '/') {
        e.preventDefault();
        openSearchDialog(document.activeElement);
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        toggleFocusMode();
      } else if (e.key === 'ArrowLeft' && !$pagerPrev.hidden) {
        location.hash = $pagerPrev.getAttribute('href');
      } else if (e.key === 'ArrowRight' && !$pagerNext.hidden) {
        location.hash = $pagerNext.getAttribute('href');
      }
    });

    // Set initial sidebar aria state and keep synced on viewport resize
    const mobileMql = window.matchMedia('(max-width: 860px)');
    const syncViewportSidebar = () => {
      if (mobileMql.matches) {
        closeMobileSidebar();
      } else {
        $sidebar.classList.remove('mobile-open');
        $backdrop.classList.remove('open');
        $sidebarToggle.setAttribute('aria-expanded', String(!document.body.classList.contains('sidebar-collapsed') && !document.body.classList.contains('focus-mode')));
      }
    };
    if (typeof mobileMql.addEventListener === 'function') {
      mobileMql.addEventListener('change', syncViewportSidebar);
    }
    syncViewportSidebar();

    const initialSlug = location.hash.replace(/^#/, '');
    const activeList = getActiveChapters();
    showChapter(initialSlug || (activeList[0] && activeList[0].slug) || '');
  }

  init();
})();
