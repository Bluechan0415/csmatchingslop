/* ==========================================================================
   GEAR DROP — game logic
   Vanilla JS, zero runtime dependencies. Works from a static server or file://.
   ========================================================================== */

(function () {
  'use strict';

  // ------------------------------------------------------------------------
  // Constants & game data
  // ------------------------------------------------------------------------

  const GAME_MS = 60 * 1000;
  const PENALTY_MS = 3 * 1000;
  const CORRECT_POINTS = 100;
  const WAVE_BONUS = 50;
  const WAVE_DELAY = 620;
  const DRAG_THRESHOLD = 6;
  const STORAGE_BEST = 'geardrop.best.v1';
  const STORAGE_MUTED = 'geardrop.muted.v1';

  const OWNERS = [
    { id: 'niko', name: 'niko', gear: 'deagle', photo: 'assets/players/niko.png', photoAlt: 'niko portrait — shrimp body with niko\u2019s face', accent: '#ffb347', accentWash: 'rgba(255,179,71,.14)' },
    { id: 'karrigan', name: 'karrigan', gear: 'smoke', photo: 'assets/players/karrigan.png', photoAlt: 'karrigan portrait — ambulance with karrigan\u2019s face', accent: '#5bd6c8', accentWash: 'rgba(91,214,200,.14)' },
    { id: 'im', name: 'im', gear: 'ak', photo: 'assets/players/im.png', photoAlt: 'im portrait — illustrated esports warrior', accent: '#a7b3ff', accentWash: 'rgba(167,179,255,.14)' },
    { id: 'danking', name: 'danking', gear: 'scout', photo: 'assets/players/danking.png', photoAlt: 'danking portrait — team jersey headshot', accent: '#ff8b9e', accentWash: 'rgba(255,139,158,.14)' }
  ];

  const GEAR = [
    { id: 'deagle', name: 'Desert Eagle', category: 'Pistol', owner: 'niko', code: 'G-01', accent: '#ffb347', wash: 'rgba(255,179,71,.13)' },
    { id: 'smoke', name: 'Smoke Bomb', category: 'Grenade', owner: 'karrigan', code: 'G-02', accent: '#5bd6c8', wash: 'rgba(91,214,200,.13)' },
    { id: 'ak', name: 'AK-47', category: 'Rifle', owner: 'im', code: 'G-03', accent: '#a7b3ff', wash: 'rgba(167,179,255,.13)' },
    { id: 'scout', name: 'Scout', category: 'Sniper', owner: 'danking', code: 'G-04', accent: '#ff8b9e', wash: 'rgba(255,139,158,.13)' }
  ];

  const GEAR_BY_ID = Object.fromEntries(GEAR.map(function (item) { return [item.id, item]; }));
  const OWNER_BY_ID = Object.fromEntries(OWNERS.map(function (owner) { return [owner.id, owner]; }));
  const BRIEF_ORDER = ['smoke', 'deagle', 'scout', 'ak'];
  const DEFAULT_ORDER = ['deagle', 'smoke', 'ak', 'scout'];

  const ICONS = {
    arrow: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h11M10.5 4.8 15.7 10l-5.2 5.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    play: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6.3 4.2 15 10l-8.7 5.8V4.2Z" fill="currentColor"/></svg>',
    restart: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M15.7 8.2A6.2 6.2 0 1 0 16 12M15.7 8.2V3.9m0 4.3h-4.3" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    check: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4.2 10.4 3.8 3.8 7.8-8.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    dropSmall: '<svg class="hint-icon-drop" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 5.8v8.4M6.8 11l3.2 3.2 3.2-3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    checkSmall: '<svg class="hint-icon-check" viewBox="0 0 20 20" aria-hidden="true"><path d="m4.2 10.4 3.8 3.8 7.8-8.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    pauseSmall: '<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><rect x="5" y="3.8" width="3.4" height="12.4" rx="1" fill="currentColor"/><rect x="11.6" y="3.8" width="3.4" height="12.4" rx="1" fill="currentColor"/></svg>'
  };

  // ------------------------------------------------------------------------
  // Storage & preferences
  // ------------------------------------------------------------------------

  function readStore(key, fallback) {
    try {
      const value = window.localStorage.getItem(key);
      return value === null ? fallback : value;
    } catch (_) {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try { window.localStorage.setItem(key, String(value)); } catch (_) { /* private mode / file storage */ }
  }

  let bestScore = Math.max(0, parseInt(readStore(STORAGE_BEST, '0'), 10) || 0);
  let muted = readStore(STORAGE_MUTED, '0') === '1';

  // ------------------------------------------------------------------------
  // DOM references
  // ------------------------------------------------------------------------

  const $ = function (selector, root) { return (root || document).querySelector(selector); };
  const $$ = function (selector, root) { return Array.from((root || document).querySelectorAll(selector)); };

  const el = {
    topbar: $('.topbar'),
    main: $('#gameMain'),
    owners: $('#owners'),
    gearTray: $('#gearTray'),
    score: $('#score'),
    hudScore: $('.hud-score'),
    timer: $('#timer'),
    timeCell: $('#timeCell'),
    timeFill: $('#timeFill'),
    wave: $('#wave'),
    waveLabel: $('#waveLabel'),
    wavePips: $('#wavePips'),
    bestScore: $('#bestScore'),
    dossierBtn: $('#dossierBtn'),
    soundBtn: $('#soundBtn'),
    toast: $('#toast'),
    toastIcon: $('#toastIcon'),
    toastTitle: $('#toastTitle'),
    toastDetail: $('#toastDetail'),
    fx: $('#fx'),
    overlay: $('#overlay'),
    overlayBackdrop: $('#overlayBackdrop'),
    modal: $('#modal'),
    srStatus: $('#srStatus')
  };

  // ------------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------------

  function freshState(phase) {
    return {
      phase: phase || 'brief',
      deadline: 0,
      remainingMs: GAME_MS,
      transition: false,
      transitionEndsAt: 0,
      transitionRemaining: 0,
      score: 0,
      deliveries: 0,
      attempts: 0,
      wave: 1,
      waveDelivered: 0,
      wavesCleared: 0,
      gearStates: { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' },
      selectedGear: null,
      order: DEFAULT_ORDER.slice()
    };
  }

  let state = freshState('brief');
  let currentModalMode = null;
  let lastWaveOrder = [];
  let timerFrame = 0;
  let waveTimer = 0;
  let toastTimer = 0;
  let announceTimer = 0;
  let scoreBumpTimer = 0;
  let lastTickSecond = null;
  let keyboardIntent = false;
  let ignoreGearClickUntil = 0;
  let suppressOwnerClickUntil = 0;
  let drag = null;
  let modalReturnFocus = null;
  const ownerTimers = new Map();

  // ------------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------------

  function padScore(value) {
    return String(Math.max(0, Math.floor(Number(value) || 0))).padStart(4, '0');
  }

  function formatTime(ms) {
    const tenths = Math.max(0, Math.ceil(ms / 100));
    const totalSeconds = Math.floor(tenths / 10);
    const tenth = tenths % 10;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0') + '.' + tenth;
  }

  function accuracyPercent() {
    return state.attempts > 0 ? Math.round((state.deliveries / state.attempts) * 100) : 0;
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function shuffle(list) {
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const swap = copy[i];
      copy[i] = copy[j];
      copy[j] = swap;
    }
    return copy;
  }

  function nextWaveOrder() {
    let order = shuffle(DEFAULT_ORDER);
    if (lastWaveOrder.length === order.length && order.every(function (id, index) { return id === lastWaveOrder[index]; })) {
      order = order.slice(1).concat(order[0]);
    }
    lastWaveOrder = order.slice();
    return order;
  }

  function gearSvg(gearId, className) {
    return '<svg class="' + (className || 'gear-art') + '" viewBox="0 0 300 150" aria-hidden="true" focusable="false"><use href="#art-' + gearId + '"></use></svg>';
  }

  function ownerCardEl(ownerId) {
    return el.owners.querySelector('.owner-card[data-owner="' + ownerId + '"]');
  }

  function gearCardEl(gearId) {
    return el.gearTray.querySelector('.gear-card[data-gear="' + gearId + '"]');
  }

  // ------------------------------------------------------------------------
  // Audio — all effects are synthesized, so there are no media files to load.
  // ------------------------------------------------------------------------

  let audioCtx = null;
  let masterGain = null;

  function ensureAudio() {
    if (muted) return null;
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return null;
    try {
      if (!audioCtx) {
        audioCtx = new AudioCtor();
        masterGain = audioCtx.createGain();
        masterGain.gain.value = 0.2;
        masterGain.connect(audioCtx.destination);
      }
      if (audioCtx.state === 'suspended') audioCtx.resume();
      return audioCtx;
    } catch (_) {
      return null;
    }
  }

  function tone(freq, start, duration, type, volume, endFreq) {
    const ctx = ensureAudio();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime + (start || 0);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      if (endFreq) osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + duration);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume), t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
      osc.connect(gain);
      gain.connect(masterGain);
      osc.start(t0);
      osc.stop(t0 + duration + 0.03);
    } catch (_) { /* audio is a progressive enhancement */ }
  }

  function sfx(name) {
    if (muted) return;
    switch (name) {
      case 'click':
        tone(430, 0, 0.045, 'triangle', 0.1, 380);
        break;
      case 'pickup':
        tone(520, 0, 0.055, 'triangle', 0.11, 640);
        break;
      case 'start':
        tone(320, 0, 0.16, 'triangle', 0.16, 520);
        tone(640, 0.11, 0.16, 'triangle', 0.13, 860);
        break;
      case 'correct':
        tone(659.25, 0, 0.13, 'triangle', 0.16);
        tone(830.61, 0.065, 0.14, 'triangle', 0.15);
        tone(987.77, 0.13, 0.18, 'triangle', 0.16);
        tone(1318.51, 0.13, 0.2, 'sine', 0.07);
        break;
      case 'wave':
        tone(130.81, 0, 0.34, 'sine', 0.11);
        tone(523.25, 0.02, 0.2, 'triangle', 0.15);
        tone(659.25, 0.095, 0.2, 'triangle', 0.15);
        tone(783.99, 0.17, 0.22, 'triangle', 0.15);
        tone(1046.5, 0.245, 0.28, 'triangle', 0.17);
        break;
      case 'wrong':
        tone(175, 0, 0.24, 'sawtooth', 0.12, 92);
        tone(120, 0.05, 0.25, 'square', 0.055, 70);
        break;
      case 'tick':
        tone(880, 0, 0.038, 'square', 0.045);
        break;
      case 'end':
        tone(523.25, 0, 0.22, 'triangle', 0.15);
        tone(392, 0.16, 0.25, 'triangle', 0.14);
        tone(329.63, 0.32, 0.3, 'triangle', 0.13);
        tone(261.63, 0.5, 0.52, 'sine', 0.13, 196);
        break;
      case 'record':
        tone(1046.5, 0, 0.18, 'sine', 0.075);
        tone(1318.51, 0.1, 0.24, 'sine', 0.07);
        tone(1567.98, 0.2, 0.34, 'sine', 0.065);
        break;
      default:
        break;
    }
  }

  function updateSoundButton() {
    el.soundBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    el.soundBtn.setAttribute('aria-label', 'Mute sound');
    el.soundBtn.title = muted ? 'Sound is muted — click or press M to unmute' : 'Mute sound (M)';
  }

  function toggleMute() {
    muted = !muted;
    writeStore(STORAGE_MUTED, muted ? '1' : '0');
    updateSoundButton();
    if (!muted) sfx('click');
    announce(muted ? 'Sound muted.' : 'Sound on.');
  }

  // ------------------------------------------------------------------------
  // HUD, announcements, toasts
  // ------------------------------------------------------------------------

  function updateScore(bump) {
    el.score.textContent = padScore(state.score);
    el.bestScore.textContent = padScore(bestScore);
    if (bump) {
      el.hudScore.classList.remove('is-bumped');
      void el.hudScore.offsetWidth;
      el.hudScore.classList.add('is-bumped');
      clearTimeout(scoreBumpTimer);
      scoreBumpTimer = window.setTimeout(function () { el.hudScore.classList.remove('is-bumped'); }, 390);
    }
  }

  function updateTimerUI(ms) {
    const clamped = Math.max(0, Math.min(GAME_MS, ms));
    el.timer.textContent = formatTime(clamped);
    if (clamped <= 0) {
      // Jump straight to empty at the final whistle instead of animating behind
      // the result dialog.
      el.timeFill.style.transition = 'none';
      el.timeFill.style.width = '0%';
    } else {
      el.timeFill.style.transition = '';
      el.timeFill.style.width = ((clamped / GAME_MS) * 100).toFixed(2) + '%';
    }
    const critical = clamped <= 10000 && clamped > 0;
    const warning = clamped <= 20000 && clamped > 10000;
    el.timeCell.classList.toggle('is-critical', critical);
    el.timeCell.classList.toggle('is-warning', warning);
  }

  function updateWaveUI() {
    const label = String(state.wave).padStart(2, '0');
    el.wave.textContent = label;
    el.waveLabel.textContent = label;
    let pips = '';
    for (let i = 0; i < 4; i += 1) {
      pips += '<span class="pip' + (i < state.waveDelivered ? ' is-filled' : '') + '"></span>';
    }
    el.wavePips.innerHTML = pips;
    el.wavePips.setAttribute('aria-label', state.waveDelivered + ' of 4 gear delivered this wave');
  }

  function announce(message) {
    clearTimeout(announceTimer);
    el.srStatus.textContent = '';
    announceTimer = window.setTimeout(function () { el.srStatus.textContent = message; }, 30);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    el.toast.classList.remove('is-show');
  }

  function showToast(kind, title, detail, duration) {
    clearTimeout(toastTimer);
    const icons = { success: '✓', error: '×', wave: '★', info: 'i' };
    el.toast.className = 'toast toast-' + kind;
    el.toastIcon.textContent = icons[kind] || 'i';
    el.toastTitle.textContent = title;
    el.toastDetail.textContent = detail || '';
    void el.toast.offsetWidth;
    el.toast.classList.add('is-show');
    toastTimer = window.setTimeout(function () { el.toast.classList.remove('is-show'); }, duration || 1200);
  }

  function updateDossierButton() {
    const canPause = state.phase === 'playing' && !currentModalMode;
    el.dossierBtn.disabled = !canPause;
  }

  // ------------------------------------------------------------------------
  // Board rendering
  // ------------------------------------------------------------------------

  function renderOwners() {
    el.owners.innerHTML = OWNERS.map(function (owner, index) {
      const gear = GEAR_BY_ID[owner.gear];
      return (
        '<div class="owner-card" role="button" tabindex="0" data-owner="' + owner.id + '" data-gear="' + owner.gear + '" ' +
          'style="--accent:' + owner.accent + ';--accent-wash:' + owner.accentWash + '" ' +
          'aria-label="' + owner.name + '. Drop ' + gear.name + ' here.">' +
          '<div class="owner-topline">' +
            '<span class="owner-index">OWNER <b>' + String(index + 1).padStart(2, '0') + '</b></span>' +
            '<span class="owner-status"><span class="owner-status-dot"></span><span class="owner-status-text">READY</span></span>' +
          '</div>' +
          '<div class="owner-visual">' +
            '<div class="owner-portrait" data-owner="' + owner.id + '">' +
              '<img class="owner-photo photo-' + owner.id + '" src="' + owner.photo + '" alt="' + owner.photoAlt + '" draggable="false">' +
              '<div class="owner-drop-art" aria-hidden="true">' +
                gearSvg(owner.gear, 'owner-art') +
                '<span class="owner-check">' + ICONS.check + '</span>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="owner-name-wrap">' +
            '<span class="owner-kicker">SIGNATURE OWNER</span>' +
            '<h2 class="owner-name">' + owner.name + '</h2>' +
          '</div>' +
          '<div class="owner-footer" aria-hidden="true">' +
            ICONS.dropSmall + '<span class="owner-hint-text">DRAG GEAR HERE</span>' + ICONS.checkSmall +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  function gearInnerHTML(gear) {
    return (
      '<div class="gear-topline">' +
        '<span class="gear-cat">' + gear.category + '</span>' +
        '<span class="gear-code">' + gear.code + '</span>' +
      '</div>' +
      '<div class="gear-face">' +
        '<div class="gear-art-wrap">' + gearSvg(gear.id) + '</div>' +
        '<div class="gear-info">' +
          '<h3 class="gear-name">' + gear.name + '</h3>' +
          '<span class="gear-grip" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>' +
        '</div>' +
      '</div>' +
      '<div class="gear-done" aria-hidden="true">' +
        '<span class="gear-done-badge">' + ICONS.check + '</span>' +
        '<span class="gear-done-label">DELIVERED</span>' +
      '</div>'
    );
  }

  function renderTray() {
    el.gearTray.innerHTML = state.order.map(function (gearId, index) {
      const gear = GEAR_BY_ID[gearId];
      return (
        '<div class="gear-card" role="button" tabindex="0" aria-pressed="false" data-gear="' + gear.id + '" ' +
          'style="--i:' + index + ';--gear-accent:' + gear.accent + ';--gear-wash:' + gear.wash + '">' +
          gearInnerHTML(gear) +
        '</div>'
      );
    }).join('');
  }

  function refreshOwners() {
    $$('.owner-card', el.owners).forEach(function (card) {
      const owner = OWNER_BY_ID[card.dataset.owner];
      const gearId = card.dataset.gear;
      if (!owner || !GEAR_BY_ID[gearId]) return;
      const gear = GEAR_BY_ID[gearId];
      const filled = state.gearStates[gearId] === 'delivered';
      const target = !!state.selectedGear && !filled && state.phase === 'playing' && !currentModalMode;
      const wrong = card.classList.contains('is-wrong');
      const over = card.classList.contains('is-drag-over');
      card.classList.toggle('is-filled', filled);
      card.classList.toggle('is-target', target);
      card.tabIndex = filled ? -1 : 0;
      let status = 'READY';
      let hint = 'DRAG GEAR HERE';
      if (filled) {
        status = wrong ? 'WRONG' : over ? 'FULL' : 'LOCKED IN';
        hint = wrong ? 'WRONG OWNER' : over ? 'ALREADY FILLED' : 'DELIVERED +100';
      } else if (wrong) {
        status = 'WRONG';
        hint = 'WRONG OWNER';
      } else if (over) {
        status = 'RELEASE';
        hint = 'RELEASE TO DELIVER';
      } else if (target) {
        status = 'TAP TO SEND';
        hint = 'TAP TO DELIVER';
      }

      const statusEl = $('.owner-status-text', card);
      const hintEl = $('.owner-hint-text', card);
      if (statusEl) statusEl.textContent = status;
      if (hintEl) hintEl.textContent = hint;

      let label;
      if (filled) {
        label = owner.name + '. ' + gear.name + ' delivered.';
      } else if (state.selectedGear) {
        label = owner.name + '. Deliver ' + GEAR_BY_ID[state.selectedGear].name + ' here.';
      } else {
        label = owner.name + ', owner ' + (OWNERS.indexOf(owner) + 1) + '. Drop ' + gear.name + ' here.';
      }
      card.setAttribute('aria-label', label);
    });
  }

  function refreshGear() {
    $$('.gear-card', el.gearTray).forEach(function (card) {
      const gearId = card.dataset.gear;
      const gear = GEAR_BY_ID[gearId];
      if (!gear) return;
      const delivered = state.gearStates[gearId] === 'delivered';
      const selected = state.selectedGear === gearId && !delivered;
      const dragging = !!(drag && drag.started && drag.gearId === gearId);
      card.classList.toggle('is-delivered', delivered);
      card.classList.toggle('is-selected', selected);
      card.classList.toggle('is-dragging-source', dragging);
      card.setAttribute('aria-pressed', selected ? 'true' : 'false');
      card.setAttribute('aria-disabled', delivered ? 'true' : 'false');
      card.tabIndex = delivered ? -1 : 0;

      if (delivered) {
        card.setAttribute('aria-label', gear.name + ' delivered.');
      } else if (selected) {
        card.setAttribute('aria-label', gear.name + ', ' + gear.category + '. Selected. Choose an owner, or press Enter to put it back.');
      } else {
        card.setAttribute('aria-label', gear.name + ', ' + gear.category + '. Drag to an owner, or press Enter to pick up.');
      }
    });
    updateWaveUI();
  }

  // ------------------------------------------------------------------------
  // Focus helpers
  // ------------------------------------------------------------------------

  function focusAvailableGear(preferredId) {
    if (state.phase !== 'playing' || currentModalMode) return;
    let card = preferredId ? el.gearTray.querySelector('.gear-card[data-gear="' + preferredId + '"]:not(.is-delivered)') : null;
    if (!card) card = el.gearTray.querySelector('.gear-card:not(.is-delivered)');
    if (card) card.focus({ preventScroll: true });
    else el.main.focus({ preventScroll: true });
  }

  function firstOpenOwner() {
    return el.owners.querySelector('.owner-card:not(.is-filled)') || el.owners.querySelector('.owner-card');
  }

  function focusFirstOpenOwner() {
    const owner = firstOpenOwner();
    if (owner) owner.focus({ preventScroll: true });
  }

  function moveOwnerFocus(card, direction) {
    const openCards = $$('.owner-card:not(.is-filled)', el.owners);
    if (!openCards.length) return;
    const currentIndex = openCards.indexOf(card);
    let nextIndex;
    if (currentIndex === -1) nextIndex = 0;
    else nextIndex = (currentIndex + direction + openCards.length) % openCards.length;
    openCards[nextIndex].focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------------
  // Selection, drops, scoring
  // ------------------------------------------------------------------------

  function clearSelection(restoreFocus) {
    const previous = state.selectedGear;
    state.selectedGear = null;
    refreshGear();
    refreshOwners();
    if (restoreFocus && previous) focusAvailableGear(previous);
  }

  function toggleGearSelection(gearId, viaKeyboard) {
    if (state.phase !== 'playing' || state.transition) return;
    if (state.gearStates[gearId] !== 'tray') return;
    const wasSelected = state.selectedGear === gearId;
    state.selectedGear = wasSelected ? null : gearId;
    refreshGear();
    refreshOwners();
    if (state.selectedGear) {
      sfx('pickup');
      announce(GEAR_BY_ID[gearId].name + ' selected. Choose its owner.');
      if (viaKeyboard) focusFirstOpenOwner();
    } else {
      sfx('click');
      announce('Selection cleared.');
    }
  }

  function scheduleOwnerTimer(ownerId, type, callback, delay) {
    let record = ownerTimers.get(ownerId);
    if (!record) {
      record = {};
      ownerTimers.set(ownerId, record);
    }
    clearTimeout(record[type]);
    record[type] = window.setTimeout(function () {
      record[type] = 0;
      callback();
    }, delay);
  }

  function clearOwnerTimers() {
    ownerTimers.forEach(function (record) {
      clearTimeout(record.wrong);
      clearTimeout(record.pop);
    });
    ownerTimers.clear();
  }

  function clearOwnerFx() {
    $$('.owner-card', el.owners).forEach(function (card) {
      card.classList.remove('is-drag-over', 'is-wrong', 'just-filled', 'is-target');
    });
  }

  function attemptDrop(gearId, ownerId) {
    if (state.phase !== 'playing' || currentModalMode) return null;
    const gear = GEAR_BY_ID[gearId];
    const owner = OWNER_BY_ID[ownerId];
    if (!gear || !owner || state.gearStates[gearId] !== 'tray') return null;

    state.attempts += 1;
    state.selectedGear = null;
    const ownerEl = ownerCardEl(ownerId);
    const ownerFilled = state.gearStates[owner.gear] === 'delivered';

    if (gear.owner === ownerId) {
      state.gearStates[gearId] = 'delivered';
      state.deliveries += 1;
      state.score += CORRECT_POINTS;
      state.waveDelivered += 1;
      const cleared = state.waveDelivered >= 4;

      if (cleared) {
        state.score += WAVE_BONUS;
        state.wavesCleared += 1;
        state.transition = true;
        state.transitionEndsAt = performance.now() + WAVE_DELAY;
        state.transitionRemaining = WAVE_DELAY;
      }

      clearOwnerTimers();
      clearOwnerFx();
      refreshGear();
      refreshOwners();
      updateScore(true);

      if (ownerEl) {
        void ownerEl.offsetWidth;
        ownerEl.classList.add('just-filled');
        scheduleOwnerTimer(ownerId, 'pop', function () { ownerEl.classList.remove('just-filled'); }, 520);
        const rect = ownerEl.getBoundingClientRect();
        if (cleared) {
          burstConfetti({ x: rect.left + rect.width / 2, y: rect.top + rect.height * 0.36, count: 26, power: 1.05 });
        }
      }

      if (cleared) {
        clearTimeout(waveTimer);
        waveTimer = window.setTimeout(function () {
          waveTimer = 0;
          if (state.phase === 'playing') advanceWave();
        }, WAVE_DELAY);
        sfx('wave');
        showToast('wave', 'WAVE CLEAR +50', 'Four for four. Wave ' + (state.wave + 1) + ' incoming.', 1300);
        announce('Correct. ' + gear.name + ' delivered to ' + owner.name + '. Wave ' + state.wave + ' cleared. Fifty point bonus. Fresh gear incoming.');
      } else {
        sfx('correct');
        showToast('success', 'CLUTCH DROP +100', gear.name + ' → ' + owner.name, 1050);
        announce('Correct. ' + gear.name + ' delivered to ' + owner.name + '. Plus 100 points.');
      }
      return { correct: true, cleared: cleared };
    }

    // Wrong owner: no points lost, but the clock gets three seconds shorter.
    state.deadline -= PENALTY_MS;
    const remaining = Math.max(0, state.deadline - performance.now());
    state.remainingMs = remaining;
    refreshGear();
    if (ownerEl) {
      ownerEl.classList.remove('is-drag-over', 'just-filled');
      void ownerEl.offsetWidth;
      ownerEl.classList.add('is-wrong');
      scheduleOwnerTimer(ownerId, 'wrong', function () {
        ownerEl.classList.remove('is-wrong');
        refreshOwners();
      }, 560);
    }
    refreshOwners();
    updateTimerUI(remaining);
    sfx('wrong');
    if (ownerFilled) {
      showToast('error', 'WRONG OWNER −3s', owner.name + '\u2019s slot is already locked in.', 1300);
      announce('Wrong owner. ' + owner.name + '\u2019s slot is already filled. Three seconds deducted.');
    } else {
      showToast('error', 'WRONG OWNER −3s', gear.name + ' doesn\u2019t belong to ' + owner.name + '.', 1300);
      announce('Wrong owner. ' + gear.name + ' does not belong to ' + owner.name + '. Three seconds deducted.');
    }
    if (remaining <= 0) finishGame();
    return { correct: false, cleared: false };
  }

  function advanceWave() {
    if (state.phase !== 'playing' || !state.transition) return;
    state.transition = false;
    state.transitionEndsAt = 0;
    state.transitionRemaining = 0;
    state.wave += 1;
    state.waveDelivered = 0;
    state.selectedGear = null;
    GEAR.forEach(function (gear) { state.gearStates[gear.id] = 'tray'; });
    clearOwnerTimers();
    clearOwnerFx();
    document.body.classList.add('suppress-hover');
    state.order = nextWaveOrder();
    renderTray();
    refreshOwners();
    refreshGear();
    sfx('pickup');
    announce('Wave ' + state.wave + '. Fresh gear on the tray.');
    if (keyboardIntent) window.requestAnimationFrame(function () { focusAvailableGear(); });
  }

  // ------------------------------------------------------------------------
  // Confetti
  // ------------------------------------------------------------------------

  function burstConfetti(options) {
    if (prefersReducedMotion()) return;
    const settings = options || {};
    const x = settings.x || window.innerWidth / 2;
    const y = settings.y || window.innerHeight * 0.35;
    const count = settings.count || 24;
    const power = settings.power || 1;
    const bias = settings.bias || 0;
    const colors = ['#c9f24b', '#ffb347', '#5bd6c8', '#a7b3ff', '#ff8b9e', '#f0f2df'];
    const nodes = [];
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < count; i += 1) {
      const node = document.createElement('i');
      node.className = 'confetti';
      const width = 4 + Math.random() * 5;
      const height = 8 + Math.random() * 8;
      const lean = bias + (Math.random() - 0.5) * 1.32;
      const speed = (105 + Math.random() * 215) * power;
      const dx = Math.sin(lean) * speed;
      const dy = -Math.cos(lean) * speed;
      const round = Math.random() < 0.24;
      node.style.left = x.toFixed(1) + 'px';
      node.style.top = y.toFixed(1) + 'px';
      node.style.width = (round ? width * 0.8 : width).toFixed(1) + 'px';
      node.style.height = (round ? width * 0.8 : height).toFixed(1) + 'px';
      node.style.background = colors[Math.floor(Math.random() * colors.length)];
      node.style.borderRadius = round ? '50%' : '1px';
      node.style.setProperty('--dx', dx.toFixed(1) + 'px');
      node.style.setProperty('--dy', dy.toFixed(1) + 'px');
      node.style.setProperty('--rot', (Math.random() * 900 - 450).toFixed(0) + 'deg');
      node.style.setProperty('--dur', (760 + Math.random() * 390).toFixed(0) + 'ms');
      node.style.setProperty('--delay', (Math.random() * 85).toFixed(0) + 'ms');
      nodes.push(node);
      fragment.appendChild(node);
    }
    el.fx.appendChild(fragment);
    window.setTimeout(function () {
      nodes.forEach(function (node) { if (node.parentNode) node.parentNode.removeChild(node); });
    }, 1700);
  }

  function spawnResultConfetti(isNewBest) {
    if (currentModalMode !== 'result' || prefersReducedMotion()) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    burstConfetti({ x: w * 0.5, y: h * 0.34, count: isNewBest ? 52 : 34, power: 1.45 });
    if (isNewBest) {
      window.setTimeout(function () {
        if (currentModalMode !== 'result') return;
        burstConfetti({ x: w * 0.12, y: h * 0.58, count: 20, power: 1.1, bias: -0.42 });
        burstConfetti({ x: w * 0.88, y: h * 0.58, count: 20, power: 1.1, bias: 0.42 });
      }, 180);
    }
  }

  // ------------------------------------------------------------------------
  // Dragging
  // ------------------------------------------------------------------------

  function ownerIdAtPoint(clientX, clientY) {
    let stack;
    if (document.elementsFromPoint) stack = document.elementsFromPoint(clientX, clientY);
    else {
      const node = document.elementFromPoint(clientX, clientY);
      stack = node ? [node] : [];
    }
    for (let i = 0; i < stack.length; i += 1) {
      const node = stack[i];
      if (!node || !node.closest) continue;
      const card = node.closest('.owner-card');
      if (card && el.owners.contains(card)) return card.dataset.owner;
    }
    return null;
  }

  function setDragHover(ownerId) {
    if (!drag) return;
    if (drag.hoverOwnerId === ownerId) return;
    drag.hoverOwnerId = ownerId;
    $$('.owner-card.is-drag-over', el.owners).forEach(function (card) { card.classList.remove('is-drag-over'); });
    if (ownerId) {
      const card = ownerCardEl(ownerId);
      if (card) card.classList.add('is-drag-over');
    }
    refreshOwners();
  }

  function createGhost() {
    const gear = GEAR_BY_ID[drag.gearId];
    // A previous ghost may still be fading out from a quick follow-up drag.
    // Only one preview should ever be attached at a time.
    $$('.gear-ghost').forEach(function (oldGhost) { oldGhost.remove(); });
    const ghost = document.createElement('div');
    ghost.className = 'gear-card gear-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.width = drag.width + 'px';
    ghost.style.height = drag.height + 'px';
    ghost.style.setProperty('--gear-accent', gear.accent);
    ghost.style.setProperty('--gear-wash', gear.wash);
    ghost.innerHTML = gearInnerHTML(gear);
    document.body.appendChild(ghost);
    drag.ghost = ghost;
    drag.started = true;
    drag.sourceEl.classList.add('is-dragging-source');
    document.body.classList.add('is-dragging');
    if (state.selectedGear === drag.gearId) {
      // Keep the card selected underneath; the drag preview is the strong visual.
    }
    refreshGear();
    sfx('pickup');
  }

  function positionGhost(clientX, clientY) {
    if (!drag || !drag.ghost) return;
    drag.lastX = clientX;
    drag.lastY = clientY;
    const x = clientX - drag.offsetX;
    const y = clientY - drag.offsetY;
    drag.ghost.style.transform = 'translate3d(' + x.toFixed(1) + 'px, ' + y.toFixed(1) + 'px, 0) rotate(-1.6deg) scale(1.035)';
  }

  function onGearPointerDown(event) {
    keyboardIntent = false;
    document.body.classList.remove('suppress-hover');
    if (currentModalMode || state.phase !== 'playing' || state.transition || drag) return;
    const card = event.target.closest ? event.target.closest('.gear-card') : null;
    if (!card || !el.gearTray.contains(card)) return;
    const gearId = card.dataset.gear;
    if (!gearId || state.gearStates[gearId] !== 'tray') return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    const rect = card.getBoundingClientRect();
    drag = {
      pointerId: event.pointerId,
      gearId: gearId,
      sourceEl: card,
      cardRect: rect,
      startX: event.clientX,
      startY: event.clientY,
      // The preview floats just above the pointer so the hovered owner's name
      // and crest stay visible underneath it.
      offsetX: rect.width / 2,
      offsetY: rect.height + 18,
      width: rect.width,
      height: rect.height,
      started: false,
      ghost: null,
      hoverOwnerId: null
    };
    try { card.setPointerCapture(event.pointerId); } catch (_) { /* older browsers */ }
    if (state.selectedGear && state.selectedGear !== gearId) {
      state.selectedGear = null;
      refreshOwners();
      refreshGear();
    }
  }

  function onWindowPointerMove(event) {
    document.body.classList.remove('suppress-hover');
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.started) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.sqrt(dx * dx + dy * dy) < DRAG_THRESHOLD) return;
      createGhost();
    }
    positionGhost(event.clientX, event.clientY);
    setDragHover(ownerIdAtPoint(event.clientX, event.clientY));
    if (event.cancelable) event.preventDefault();
  }

  function animateGhostHome(ghost, sourceEl, sourceRect, sourceWidth) {
    if (!ghost) {
      if (sourceEl) sourceEl.classList.remove('is-dragging-source');
      return;
    }
    if (prefersReducedMotion() || !ghost.animate) {
      ghost.remove();
      if (sourceEl) sourceEl.classList.remove('is-dragging-source');
      return;
    }
    const from = ghost.style.transform || 'none';
    const to = 'translate3d(' + sourceRect.left.toFixed(1) + 'px, ' + sourceRect.top.toFixed(1) + 'px, 0) rotate(0deg) scale(.97)';
    let finished = false;
    const finish = function () {
      if (finished) return;
      finished = true;
      if (ghost.parentNode) ghost.remove();
      if (sourceEl) sourceEl.classList.remove('is-dragging-source');
    };
    try {
      const animation = ghost.animate(
        [{ transform: from, opacity: 1 }, { transform: to, opacity: 0.16 }],
        { duration: 220, easing: 'cubic-bezier(.2,.78,.2,1)' }
      );
      animation.onfinish = finish;
      animation.oncancel = finish;
    } catch (_) {
      finish();
    }
    window.setTimeout(finish, 320);
  }

  function onWindowPointerUp(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const current = drag;
    if (!current.started) {
      drag = null;
      const rect = current.cardRect;
      const insideSource = event.clientX >= rect.left && event.clientX <= rect.right &&
        event.clientY >= rect.top && event.clientY <= rect.bottom;
      if (insideSource && state.phase === 'playing' && !currentModalMode) {
        // Handle a tap/click on pointerup so touch selection is immediate and
        // does not depend on a synthesized click arriving after a scroll.
        ignoreGearClickUntil = performance.now() + 350;
        toggleGearSelection(current.gearId, false);
      }
      return;
    }

    const ownerId = ownerIdAtPoint(event.clientX, event.clientY);
    const ghost = current.ghost;
    const sourceEl = current.sourceEl;
    drag = null;

    document.body.classList.remove('is-dragging');
    $$('.owner-card.is-drag-over', el.owners).forEach(function (card) { card.classList.remove('is-drag-over'); });
    try { sourceEl.releasePointerCapture(current.pointerId); } catch (_) { /* noop */ }
    const targetRect = sourceEl.getBoundingClientRect();
    const targetWidth = targetRect.width || current.width;

    if (ownerId) {
      ignoreGearClickUntil = performance.now() + 220;
      suppressOwnerClickUntil = performance.now() + 220;
      sourceEl.classList.remove('is-dragging-source');
      const gear = GEAR_BY_ID[current.gearId];
      const correct = gear && gear.owner === ownerId;
      if (ghost) {
        if (prefersReducedMotion() || !ghost.animate) {
          ghost.remove();
        } else {
          try {
            const from = ghost.style.transform;
            const animation = ghost.animate(
              [{ transform: from, opacity: 1 }, { transform: from + ' scale(.86)', opacity: 0 }],
              { duration: correct ? 160 : 190, easing: 'ease-out' }
            );
            animation.onfinish = function () { if (ghost.parentNode) ghost.remove(); };
            animation.oncancel = function () { if (ghost.parentNode) ghost.remove(); };
            window.setTimeout(function () { if (ghost.parentNode) ghost.remove(); }, 260);
          } catch (_) { ghost.remove(); }
        }
      }
      refreshGear();
      refreshOwners();
      attemptDrop(current.gearId, ownerId);
    } else {
      ignoreGearClickUntil = performance.now() + 180;
      animateGhostHome(ghost, sourceEl, targetRect, targetWidth);
      refreshGear();
      refreshOwners();
    }
  }

  function onWindowPointerCancel(event) {
    if (drag && event.pointerId === drag.pointerId) cancelDrag({ snapBack: false });
  }

  function cancelDrag(options) {
    if (!drag) return;
    const settings = options || {};
    const current = drag;
    drag = null;
    document.body.classList.remove('is-dragging');
    $$('.owner-card.is-drag-over', el.owners).forEach(function (card) { card.classList.remove('is-drag-over'); });
    const sourceEl = current.sourceEl;
    if (current.started && current.ghost) {
      if (settings.snapBack && sourceEl && sourceEl.isConnected) {
        animateGhostHome(current.ghost, sourceEl, sourceEl.getBoundingClientRect(), current.width);
      } else {
        current.ghost.remove();
        if (sourceEl) sourceEl.classList.remove('is-dragging-source');
      }
    } else if (sourceEl) {
      sourceEl.classList.remove('is-dragging-source');
    }
    try { if (sourceEl) sourceEl.releasePointerCapture(current.pointerId); } catch (_) { /* noop */ }
    refreshGear();
    refreshOwners();
  }

  // ------------------------------------------------------------------------
  // Timer
  // ------------------------------------------------------------------------

  function tick(now) {
    if (state.phase !== 'playing') return;
    const time = typeof now === 'number' ? now : performance.now();
    const remaining = Math.max(0, state.deadline - time);
    state.remainingMs = remaining;
    updateTimerUI(remaining);

    if (remaining <= 0) {
      finishGame();
      return;
    }

    const wholeSeconds = Math.ceil(remaining / 1000);
    if (remaining <= 10000 && wholeSeconds > 0 && wholeSeconds !== lastTickSecond) {
      lastTickSecond = wholeSeconds;
      sfx('tick');
    }

    timerFrame = window.requestAnimationFrame(tick);
  }

  function startTimer() {
    window.cancelAnimationFrame(timerFrame);
    timerFrame = window.requestAnimationFrame(tick);
  }

  // ------------------------------------------------------------------------
  // Game flow
  // ------------------------------------------------------------------------

  function startMatch() {
    const startedByKeyboard = keyboardIntent;
    window.cancelAnimationFrame(timerFrame);
    timerFrame = 0;
    clearTimeout(waveTimer);
    waveTimer = 0;
    clearTimeout(toastTimer);
    clearTimeout(scoreBumpTimer);
    clearOwnerTimers();
    hideToast();
    cancelDrag({ snapBack: false });
    hideOverlay(false);

    state = freshState('playing');
    state.order = nextWaveOrder();
    state.remainingMs = GAME_MS;
    state.deadline = performance.now() + GAME_MS;
    lastTickSecond = null;
    keyboardIntent = startedByKeyboard;

    clearOwnerFx();
    document.body.classList.add('suppress-hover');
    renderTray();
    refreshOwners();
    refreshGear();
    updateScore(false);
    updateTimerUI(GAME_MS);
    updateDossierButton();

    sfx('start');
    announce('Match started. Sixty seconds on the clock. Drag each item to its rightful owner, or tap a gear card and then tap an owner.');
    startTimer();
    window.requestAnimationFrame(function () {
      if (startedByKeyboard) focusAvailableGear();
      else el.main.focus({ preventScroll: true });
    });
  }

  function pauseGame() {
    if (state.phase !== 'playing' || currentModalMode) return;
    const now = performance.now();
    state.remainingMs = Math.max(0, state.deadline - now);
    if (state.transition) {
      state.transitionRemaining = Math.max(0, state.transitionEndsAt - now);
      clearTimeout(waveTimer);
      waveTimer = 0;
    }
    state.phase = 'paused';
    window.cancelAnimationFrame(timerFrame);
    timerFrame = 0;
    clearOwnerTimers();
    cancelDrag({ snapBack: false });
    clearOwnerFx();
    hideToast();
    state.selectedGear = null;
    refreshGear();
    refreshOwners();
    updateTimerUI(state.remainingMs);
    sfx('click');
    showOverlay('paused');
    announce('Match paused. Timer frozen at ' + formatTime(state.remainingMs) + '. Press Escape or D to resume.');
  }

  function resumeGame() {
    if (state.phase !== 'paused') return;
    hideOverlay(false);
    state.phase = 'playing';
    document.body.classList.add('suppress-hover');
    state.deadline = performance.now() + state.remainingMs;
    if (state.transition) {
      state.transitionEndsAt = performance.now() + state.transitionRemaining;
      clearTimeout(waveTimer);
      waveTimer = window.setTimeout(function () {
        waveTimer = 0;
        if (state.phase === 'playing') advanceWave();
      }, Math.max(0, state.transitionRemaining));
    }
    updateDossierButton();
    refreshOwners();
    refreshGear();
    sfx('pickup');
    announce('Match resumed.');
    startTimer();
    if (keyboardIntent) {
      window.requestAnimationFrame(function () {
        if (state.transition) el.main.focus({ preventScroll: true });
        else focusAvailableGear();
      });
    } else {
      window.requestAnimationFrame(function () { el.main.focus({ preventScroll: true }); });
    }
  }

  function finishGame() {
    if (state.phase !== 'playing') return;
    window.cancelAnimationFrame(timerFrame);
    timerFrame = 0;
    clearTimeout(waveTimer);
    waveTimer = 0;
    clearOwnerTimers();
    cancelDrag({ snapBack: false });
    clearOwnerFx();
    hideToast();

    state.phase = 'results';
    state.remainingMs = 0;
    state.deadline = 0;
    state.transition = false;
    state.transitionEndsAt = 0;
    state.transitionRemaining = 0;
    state.selectedGear = null;
    lastTickSecond = null;

    const previousBest = bestScore;
    const isNewBest = state.score > previousBest;
    if (isNewBest) {
      bestScore = state.score;
      writeStore(STORAGE_BEST, bestScore);
    }

    updateTimerUI(0);
    updateScore(false);
    refreshGear();
    refreshOwners();
    showOverlay('result', { newBest: isNewBest });

    sfx('end');
    if (isNewBest) window.setTimeout(function () { if (state.phase === 'results') sfx('record'); }, 650);
    if (isNewBest || state.score >= 900) {
      window.setTimeout(function () { spawnResultConfetti(isNewBest); }, 180);
    }

    announce('Time. Final score ' + state.score + ' points. ' + state.deliveries + ' correct deliveries at ' + accuracyPercent() + ' percent accuracy.' + (isNewBest ? ' New personal best.' : ''));
  }

  function prepareBrief() {
    window.cancelAnimationFrame(timerFrame);
    timerFrame = 0;
    clearTimeout(waveTimer);
    waveTimer = 0;
    clearTimeout(toastTimer);
    clearTimeout(scoreBumpTimer);
    clearOwnerTimers();
    hideToast();
    cancelDrag({ snapBack: false });
    hideOverlay(false);
    state = freshState('brief');
    state.order = BRIEF_ORDER.slice();
    clearOwnerFx();
    renderTray();
    refreshOwners();
    refreshGear();
    updateScore(false);
    updateTimerUI(GAME_MS);
    updateDossierButton();
    showOverlay('brief');
  }

  // ------------------------------------------------------------------------
  // Modals & overlays
  // ------------------------------------------------------------------------

  function pairCardsHTML() {
    return GEAR.map(function (gear) {
      const owner = OWNER_BY_ID[gear.owner];
      return (
        '<div class="pair" role="group" aria-label="' + gear.name + ' goes to ' + owner.name + '" style="--accent:' + owner.accent + '">' +
          '<div class="pair-gear" aria-hidden="true">' + gearSvg(gear.id, 'pair-art') + '</div>' +
          '<div class="pair-text" aria-hidden="true">' +
            '<span class="pair-gear-name">' + gear.name + '</span>' +
            '<span class="pair-arrow">→</span>' +
            '<span class="pair-owner-wrap">' +
              '<img class="pair-avatar photo-' + owner.id + '" src="' + owner.photo + '" alt="" draggable="false">' +
              '<span class="pair-owner">' + owner.name + '</span>' +
            '</span>' +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  function dossierPanelHTML() {
    return (
      '<div class="dossier-panel">' +
        '<div class="dossier-head">' +
          '<h3 class="dossier-title">THE DOSSIER</h3>' +
          '<span class="dossier-sub">MEMORIZE THE PAIRS</span>' +
        '</div>' +
        '<div class="pairs">' + pairCardsHTML() + '</div>' +
      '</div>'
    );
  }

  function briefHTML() {
    return (
      '<div class="modal-top">' +
        '<span class="modal-kicker">PRE-MATCH BRIEF · 60 SECONDS</span>' +
        '<span class="best-badge">PERSONAL BEST <b>' + padScore(bestScore) + '</b></span>' +
      '</div>' +
      '<h2 class="brief-heading" id="modalTitle">KNOW THE LEGEND.<br><em>DROP THE GEAR.</em></h2>' +
      '<p class="brief-lede">Four pieces of iconic gear. Four legendary owners. <strong>Drag each item to its rightful owner</strong> before the clock runs out — then keep going as fresh waves roll in.</p>' +
      dossierPanelHTML() +
      '<div class="rules">' +
        '<div class="rule"><span class="rule-no">01</span><div class="rule-copy"><strong>DELIVER</strong><span>Drag a gear card onto its owner, or tap the gear then tap the owner.</span></div></div>' +
        '<div class="rule"><span class="rule-no">02</span><div class="rule-copy"><strong>CHAIN WAVES</strong><span>Correct drop +100. Clear all four for +50 and a fresh wave.</span></div></div>' +
        '<div class="rule"><span class="rule-no">03</span><div class="rule-copy"><strong>GUARD THE CLOCK</strong><span>Wrong owner costs 3 seconds. The match ends when time hits zero.</span></div></div>' +
      '</div>' +
      '<div class="modal-actions">' +
        '<button class="btn-primary" type="button" data-action="start" data-autofocus>START MATCH ' + ICONS.arrow + '</button>' +
        '<span class="cta-note"><kbd>ENTER</kbd> to drop in <span aria-hidden="true">·</span> 60-second match</span>' +
      '</div>'
    );
  }

  function pausedHTML() {
    return (
      '<div class="modal-top">' +
        '<span class="modal-kicker is-paused">MATCH PAUSED · CLOCK FROZEN</span>' +
        '<span class="best-badge">SCORE <b>' + padScore(state.score) + '</b></span>' +
      '</div>' +
      '<div class="paused-banner">' + ICONS.pauseSmall + ' TIMER STOPPED AT <b>' + formatTime(state.remainingMs) + '</b></div>' +
      '<h2 class="brief-heading" id="modalTitle">THE <em>DOSSIER.</em></h2>' +
      '<p class="brief-lede">Take a breath — the clock is frozen. Re-read the pairs, then get straight back to the drop zone.</p>' +
      dossierPanelHTML() +
      '<div class="modal-actions">' +
        '<button class="btn-primary" type="button" data-action="resume" data-autofocus>RESUME MATCH ' + ICONS.play + '</button>' +
        '<span class="cta-note"><kbd>ESC</kbd> or <kbd>D</kbd> to resume</span>' +
      '</div>'
    );
  }

  function ratingFor(score) {
    if (score < 400) {
      return {
        lead: 'ROOKIE',
        accent: 'HANDS.',
        copy: 'The clock got the better of you this time. Lock in the dossier, keep your drops clean, and run it back.'
      };
    }
    if (score < 900) {
      return {
        lead: 'STEADY',
        accent: 'AIM.',
        copy: 'A tidy shift in the drop zone. Sharpen your reads, clean up the misses, and chase a bigger wave count.'
      };
    }
    if (score < 1500) {
      return {
        lead: 'CLUTCH',
        accent: 'OPERATOR.',
        copy: 'Fast hands and sharp memory. You turned the drop zone into your own highlight reel.'
      };
    }
    return {
      lead: 'GEAR',
      accent: 'LEGEND.',
      copy: 'Untouchable reads. You know every legend and every piece of gear on sight. That is a highlight-reel run.'
    };
  }

  function resultHTML(options) {
    const rating = ratingFor(state.score);
    const accuracy = accuracyPercent();
    const bonus = state.wavesCleared * WAVE_BONUS;
    const newBest = !!(options && options.newBest);
    return (
      '<div class="modal-top">' +
        '<span class="modal-kicker">MATCH COMPLETE · 60 SECONDS</span>' +
        '<span class="best-badge">PERSONAL BEST <b>' + padScore(bestScore) + '</b></span>' +
      '</div>' +
      '<div class="result-grid">' +
        '<div class="result-copy">' +
          '<h2 class="result-heading" id="modalTitle">' + rating.lead + '<br><em>' + rating.accent + '</em></h2>' +
          '<p>' + rating.copy + '</p>' +
        '</div>' +
        '<div class="result-scorebox">' +
          '<div class="result-score-label"><span>FINAL SCORE</span><span class="new-best-pill' + (newBest ? ' is-visible' : '') + '">★ NEW BEST</span></div>' +
          '<strong class="result-score">' + padScore(state.score) + '</strong>' +
          '<div class="result-bestline"><span>PERSONAL BEST</span> <b>' + padScore(bestScore) + '</b> <span class="dot">/</span> <span>' + state.wavesCleared + ' WAVE' + (state.wavesCleared === 1 ? '' : 'S') + ' CLEARED</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="result-stats">' +
        '<div class="stat"><span>DELIVERIES</span><strong>' + String(state.deliveries).padStart(2, '0') + '</strong><small>correct drops</small></div>' +
        '<div class="stat"><span>ACCURACY</span><strong>' + accuracy + '%</strong><small>' + state.attempts + ' total attempt' + (state.attempts === 1 ? '' : 's') + '</small></div>' +
        '<div class="stat"><span>WAVE BONUS</span><strong>+' + bonus + '</strong><small>' + state.wavesCleared + ' wave' + (state.wavesCleared === 1 ? '' : 's') + ' cleared</small></div>' +
      '</div>' +
      '<div class="result-actions">' +
        '<button class="btn-primary" type="button" data-action="restart" data-autofocus>RUN IT BACK ' + ICONS.restart + '</button>' +
        '<button class="btn-secondary" type="button" data-action="brief">MATCH BRIEF</button>' +
        '<span class="cta-note"><kbd>ENTER</kbd> to restart</span>' +
      '</div>'
    );
  }

  function showOverlay(mode, options) {
    currentModalMode = mode;
    document.body.classList.add('overlay-open');
    el.topbar.inert = true;
    el.topbar.setAttribute('aria-hidden', 'true');
    el.modal.dataset.mode = mode;
    if (mode === 'brief') el.modal.innerHTML = briefHTML();
    else if (mode === 'paused') el.modal.innerHTML = pausedHTML();
    else el.modal.innerHTML = resultHTML(options || {});

    el.overlay.hidden = false;
    el.overlay.scrollTop = 0;
    el.main.inert = true;
    el.main.setAttribute('aria-hidden', 'true');
    updateDossierButton();
    window.requestAnimationFrame(function () {
      window.requestAnimationFrame(function () {
        if (!currentModalMode) return;
        const target = el.modal.querySelector('[data-autofocus]') || el.modal.querySelector('button') || el.modal;
        try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
      });
    });
  }

  function hideOverlay(focusMain) {
    currentModalMode = null;
    document.body.classList.remove('overlay-open');
    el.topbar.inert = false;
    el.topbar.removeAttribute('aria-hidden');
    el.overlay.hidden = true;
    el.modal.innerHTML = '';
    el.modal.dataset.mode = '';
    el.main.inert = false;
    el.main.removeAttribute('aria-hidden');
    updateDossierButton();
    if (focusMain) window.requestAnimationFrame(function () { el.main.focus({ preventScroll: true }); });
  }

  function trapModalFocus(event) {
    const focusable = $$('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', el.modal)
      .filter(function (node) {
        return !node.closest('svg') && node.tabIndex >= 0 && node.getClientRects().length > 0;
      });
    if (!focusable.length) {
      event.preventDefault();
      el.modal.focus({ preventScroll: true });
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    const inside = el.modal.contains(active);
    if (active === el.modal) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus({ preventScroll: true });
    } else if (!inside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus({ preventScroll: true });
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  }

  // ------------------------------------------------------------------------
  // Event listeners
  // ------------------------------------------------------------------------

  el.gearTray.addEventListener('pointerdown', onGearPointerDown);

  el.gearTray.addEventListener('click', function (event) {
    const card = event.target.closest ? event.target.closest('.gear-card') : null;
    if (!card || !el.gearTray.contains(card)) return;
    if (performance.now() < ignoreGearClickUntil) return;
    if (currentModalMode || state.phase !== 'playing') return;
    toggleGearSelection(card.dataset.gear, false);
  });

  el.gearTray.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest ? event.target.closest('.gear-card') : null;
    if (!card || !el.gearTray.contains(card)) return;
    event.preventDefault();
    if (currentModalMode || state.phase !== 'playing') return;
    toggleGearSelection(card.dataset.gear, true);
  });

  el.owners.addEventListener('click', function (event) {
    const card = event.target.closest ? event.target.closest('.owner-card') : null;
    if (!card || !el.owners.contains(card)) return;
    if (performance.now() < suppressOwnerClickUntil) return;
    if (currentModalMode || state.phase !== 'playing') return;
    if (state.transition) return;
    if (!state.selectedGear) {
      sfx('click');
      showToast('info', 'PICK UP GEAR FIRST', 'Tap a gear card below, then tap its owner.', 1350);
      announce('Pick up a gear card first, then choose its owner.');
      return;
    }
    const gearId = state.selectedGear;
    const ownerId = card.dataset.owner;
    const result = attemptDrop(gearId, ownerId);
    if (result && state.phase === 'playing' && keyboardIntent) {
      if (state.transition) window.requestAnimationFrame(function () { focusFirstOpenOwner(); });
      else focusAvailableGear(result.correct ? null : gearId);
    }
  });

  el.owners.addEventListener('keydown', function (event) {
    const card = event.target.closest ? event.target.closest('.owner-card') : null;
    if (!card || !el.owners.contains(card)) return;
    if (currentModalMode || state.phase !== 'playing') return;
    if (state.transition) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      moveOwnerFocus(card, 1);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveOwnerFocus(card, -1);
      return;
    }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (!state.selectedGear) {
      sfx('click');
      showToast('info', 'PICK UP GEAR FIRST', 'Tab to a gear card below, press Enter, then pick an owner.', 1350);
      announce('Pick up a gear card first, then choose its owner.');
      return;
    }
    const gearId = state.selectedGear;
    const ownerId = card.dataset.owner;
    const result = attemptDrop(gearId, ownerId);
    if (result && state.phase === 'playing') {
      if (state.transition) {
        window.requestAnimationFrame(function () { el.main.focus({ preventScroll: true }); });
      } else {
        window.requestAnimationFrame(function () { focusAvailableGear(result.correct ? null : gearId); });
      }
    } else if (state.phase === 'results') {
      // Result dialog manages its own focus.
    }
  });

  el.modal.addEventListener('click', function (event) {
    const button = event.target.closest ? event.target.closest('[data-action]') : null;
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'start' || action === 'restart') {
      sfx('click');
      startMatch();
    } else if (action === 'resume') {
      sfx('click');
      resumeGame();
    } else if (action === 'brief') {
      sfx('click');
      prepareBrief();
    }
  });

  el.overlayBackdrop.addEventListener('click', function () {
    if (currentModalMode === 'paused') resumeGame();
  });

  el.dossierBtn.addEventListener('click', function () {
    if (state.phase === 'playing') pauseGame();
  });

  el.soundBtn.addEventListener('click', function () {
    keyboardIntent = false;
    toggleMute();
  });

  window.addEventListener('pointerdown', function () {
    keyboardIntent = false;
    document.body.classList.remove('suppress-hover');
  }, true);

  window.addEventListener('pointermove', onWindowPointerMove, { passive: false });
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('pointercancel', onWindowPointerCancel);
  window.addEventListener('blur', function () {
    if (drag) cancelDrag({ snapBack: true });
  });

  window.addEventListener('keydown', function (event) {
    if (event.key !== 'm' && event.key !== 'M') keyboardIntent = true;
    if (event.defaultPrevented) return;

    const target = event.target;
    const onButton = !!(target && target.closest && target.closest('button'));

    if (currentModalMode === 'paused') {
      if (event.key === 'Escape' || event.key === 'd' || event.key === 'D') {
        event.preventDefault();
        resumeGame();
        return;
      }
      if (event.key === 'Enter' && !onButton) {
        event.preventDefault();
        resumeGame();
        return;
      }
      if (event.key === 'Tab') trapModalFocus(event);
      return;
    }

    if (currentModalMode === 'brief') {
      if (event.key === 'Enter' && !onButton) {
        event.preventDefault();
        startMatch();
        return;
      }
      if (event.key === 'Tab') trapModalFocus(event);
      return;
    }

    if (currentModalMode === 'result') {
      if (event.key === 'Enter' && !onButton) {
        event.preventDefault();
        startMatch();
        return;
      }
      if (event.key === 'Tab') trapModalFocus(event);
      return;
    }

    // In-game shortcuts.
    if (event.key === 'd' || event.key === 'D') {
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        pauseGame();
      }
      return;
    }
    if (event.key === 'm' || event.key === 'M') {
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        toggleMute();
      }
      return;
    }
    if (event.key === 'Escape') {
      if (drag && drag.started) {
        cancelDrag({ snapBack: true });
        announce('Drag cancelled. Gear returned to the tray.');
      } else if (state.selectedGear) {
        clearSelection(true);
        announce('Selection cleared.');
      }
    }
  });

  window.addEventListener('keydown', function (event) {
    if ((event.key === 'm' || event.key === 'M') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (currentModalMode) {
        event.preventDefault();
        toggleMute();
      }
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden && state.phase === 'playing') pauseGame();
  });

  window.addEventListener('resize', function () {
    if (drag && drag.started) positionGhost(drag.lastX || drag.startX, drag.lastY || drag.startY);
  });

  // ------------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------------

  function boot() {
    updateSoundButton();
    renderOwners();
    prepareBrief();
  }

  // Small read-only diagnostics hook, handy for automated smoke tests.
  window.__GEAR_DROP__ = {
    getState: function () {
      return {
        phase: state.phase,
        remainingMs: state.remainingMs,
        transition: state.transition,
        score: state.score,
        deliveries: state.deliveries,
        attempts: state.attempts,
        accuracy: accuracyPercent(),
        wave: state.wave,
        waveDelivered: state.waveDelivered,
        wavesCleared: state.wavesCleared,
        gearStates: Object.assign({}, state.gearStates),
        selectedGear: state.selectedGear,
        order: state.order.slice(),
        bestScore: bestScore,
        currentModalMode: currentModalMode,
        dragging: !!(drag && drag.started)
      };
    }
  };

  boot();
})();
