/* app.js — TwiLight Smart Home */

(function () {
  'use strict';

  // =============================================
  // AUTH STATE
  // =============================================
  // Public API root for the static site (GitHub Pages and any non-local host).
  // No trailing slash. Leave this empty to disable remote calls.
  // Local pages (localhost, 127.0.0.1, ::1) always use the local twilight-api.
  const PRODUCTION_API_BASE = 'https://twilight-api-production-553ca0b4.up.railway.app/api';

  const LOCAL_API_BASE = 'http://localhost:5000/api';

  function resolveApiBase() {
    const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
      return LOCAL_API_BASE;
    }

    const configured = String(PRODUCTION_API_BASE || '').trim().replace(/\/+$/, '');
    if (!configured || !/^https?:\/\//i.test(configured)) return null;
    // Pages is served over HTTPS. Skip an http:// base so the browser
    // never fires a mixed-content request when nothing public is configured.
    if (location.protocol === 'https:' && /^http:\/\//i.test(configured)) return null;
    return configured;
  }

  const API_BASE = resolveApiBase();
  let authToken = null;
  let currentUser = null;
  let guestMode = false;
  let homeReady = true;
  let homeLoadError = '';
  let homeLoadGen = 0;
  let smartFavoriteSupported = true;
  let smartListMissingNoted = false;
  let sampleSnapshot = null;
  const deviceWriteChain = new Map();

  // Tab session only. A refresh keeps the sign-in; closing the tab drops it.
  const SESSION_STORAGE_KEY = 'twilight.session';
  const PAGES_APP_URL = 'https://jonahlage.github.io/twilight-smart-home/';

  function readStoredSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.token !== 'string' || !parsed.token) return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function writeStoredSession(token, user) {
    if (!token) return;
    try {
      sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
        token: token,
        user: user || null,
      }));
    } catch (_) {
      // Private mode can block storage. The tab still works until refresh.
    }
  }

  function clearStoredSession() {
    try {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch (_) {
      // Ignore storage failures. Memory is cleared by the caller.
    }
  }

  function inviteCodeFromUrl() {
    return (new URLSearchParams(location.search).get('invite') || '').trim();
  }

  function inviteLink(code) {
    const url = new URL(PAGES_APP_URL);
    url.searchParams.set('invite', code);
    return url.toString();
  }

  const AUTH_NOTE_UNCONFIGURED =
    'This preview is not connected to a server. Sign in needs the TwiLight API. Try the demo to open the dashboard with sample data.';
  const AUTH_NOTE_UNREACHABLE =
    "Can't reach the TwiLight server. Try the demo to open the dashboard with sample data.";
  const DEMO_INTEGRATION_MESSAGE =
    'Govee and LIFX need a real account and the TwiLight API. This demo keeps changes in your browser.';

  // =============================================
  // AUTH API CALLS
  // =============================================
  function offlineResult(error) {
    return { ok: false, status: 0, offline: true, error: error };
  }

  function isAuthPath(path) {
    return String(path || '').indexOf('/auth/') === 0;
  }

  async function apiRequest(path, options = {}) {
    if (guestMode) {
      return offlineResult('This demo does not call the server. A real account and the TwiLight API are required for that.');
    }
    if (!API_BASE) {
      return offlineResult(
        isAuthPath(path)
          ? 'No server is configured for this site. Try the demo to look around with sample data.'
          : 'No TwiLight API is configured for this site.'
      );
    }

    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (authToken) {
      headers['Authorization'] = 'Bearer ' + authToken;
    }
    try {
      const res = await fetch(API_BASE + path, {
        ...options,
        headers,
      });
      const text = await res.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (_) {
          data = { error: 'Unexpected response from the server.' };
        }
      }
      if (!res.ok) {
        const error = (data && data.error) || (res.status === 404 ? 'Not found' : 'Request failed');
        return { ok: false, status: res.status, error: error, data: data };
      }
      return { ok: true, status: res.status, data: data };
    } catch (err) {
      return offlineResult(
        isAuthPath(path)
          ? "Can't reach the TwiLight server. Try the demo to look around with sample data."
          : "Can't reach the TwiLight server."
      );
    }
  }

  async function registerUser(email, password, displayName, inviteCode) {
    return apiRequest('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: email,
        password: password,
        display_name: displayName,
        invite_code: inviteCode,
      }),
    });
  }

  async function loginUser(email, password) {
    return apiRequest('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  }

  async function logoutUser() {
    return apiRequest('/auth/logout', { method: 'POST' });
  }

  async function checkSession() {
    return apiRequest('/auth/me', { method: 'GET' });
  }

  function routeMissingMessage(result, missing) {
    if (result && result.status === 404) return missing;
    return (result && result.error) || 'Request failed';
  }

  // =============================================
  // AUTH UI LOGIC
  // =============================================
  function showAuthScreen() {
    const authScreen = document.getElementById('authScreen');
    const dashboard = document.getElementById('dashboardContainer');
    if (authScreen) {
      authScreen.classList.remove('hidden');
    }
    if (dashboard) {
      dashboard.style.display = 'none';
    }
  }

  function hideAuthScreen() {
    const authScreen = document.getElementById('authScreen');
    const dashboard = document.getElementById('dashboardContainer');
    if (authScreen) {
      authScreen.classList.add('hidden');
    }
    if (dashboard) {
      dashboard.style.display = '';
    }
  }

  function updateUserDisplay() {
    if (!currentUser) return;
    const nameEl = document.getElementById('sidebarUserName');
    const emailEl = document.getElementById('sidebarUserEmail');
    const avatarEl = document.getElementById('sidebarAvatar');
    const welcomeEl = document.querySelector('.welcome-text h1 span');

    const displayName = currentUser.display_name || 'User';
    if (nameEl) nameEl.textContent = displayName;
    if (emailEl) emailEl.textContent = currentUser.email || '';
    if (avatarEl) avatarEl.textContent = displayName.charAt(0).toUpperCase();
    if (welcomeEl) welcomeEl.textContent = displayName;

    const profileName = document.getElementById('settingDisplayName');
    const profileEmail = document.getElementById('settingUserEmail');
    if (profileName && document.activeElement !== profileName) profileName.value = displayName;
    if (profileEmail) profileEmail.textContent = currentUser.email || '';

    const homeName = document.querySelector('.setting-input[aria-label="Home name"]');
    if (homeName && document.activeElement !== homeName) {
      homeName.value = guestMode ? 'Sample Home' : displayName + "'s Home";
    }
  }

  function showAuthGuidance(message) {
    const note = document.getElementById('authBackendNote');
    if (!note) return;
    if (!message) {
      note.textContent = '';
      note.hidden = true;
      return;
    }
    note.textContent = message;
    note.hidden = false;
  }

  function setSessionChrome() {
    const label = document.getElementById('signOutLabel');
    const btn = document.getElementById('signOutBtn');
    const banner = document.getElementById('guestBanner');
    document.body.classList.toggle('is-guest', guestMode);
    if (label) label.textContent = guestMode ? 'Sign in' : 'Sign Out';
    if (btn) btn.setAttribute('aria-label', guestMode ? 'Leave the demo and sign in' : 'Sign out');
    if (banner) banner.hidden = !guestMode;

    const signedIn = !guestMode && !!currentUser;
    ['energySampleNote', 'energyChartBadge', 'energyKpiTag'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.hidden = !signedIn;
    });
    const deleteCard = document.getElementById('deleteAccountCard');
    if (deleteCard) deleteCard.hidden = !signedIn;
    const trend = document.getElementById('kpiActiveTrend');
    const live = document.getElementById('kpiActiveLive');
    if (trend) trend.hidden = !guestMode;
    if (live) live.hidden = guestMode;
    const adminItem = document.getElementById('adminNavItem');
    if (adminItem) adminItem.hidden = !(signedIn && currentUser.is_admin === true);
    updateClimateCards();
  }

  function updateClimateCards() {
    const tempCard = document.getElementById('kpiTempCard');
    const humidCard = document.getElementById('kpiHumidityCard');
    if (guestMode) {
      if (tempCard) tempCard.hidden = false;
      if (humidCard) humidCard.hidden = false;
      return;
    }
    if (humidCard) humidCard.hidden = true;
    const thermos = state.devices.filter(d => d.type === 'thermostat' && d.temp != null);
    if (tempCard) tempCard.hidden = thermos.length === 0;
    if (tempCard && thermos.length) {
      const value = tempCard.querySelector('.kpi-value');
      if (value) {
        value.innerHTML = escapeHtml(thermos[0].temp) + '°<span style="font-size: var(--text-sm); font-weight: 400;">F</span>';
      }
    }
  }

  function showAuthTab(name) {
    document.querySelectorAll('.auth-tab').forEach(tab => {
      tab.classList.toggle('active', tab.dataset.tab === name);
    });
    const loginForm = document.getElementById('loginForm');
    const registerForm = document.getElementById('registerForm');
    if (loginForm) loginForm.style.display = name === 'login' ? '' : 'none';
    if (registerForm) registerForm.style.display = name === 'register' ? '' : 'none';
    hideAuthError('loginError');
    hideAuthError('registerError');
  }

  function applyInviteFromUrl() {
    const code = inviteCodeFromUrl();
    const input = document.getElementById('regInvite');
    if (input && code) input.value = code;
    if (code) showAuthTab('register');
  }

  async function expireSession() {
    clearStoredSession();
    authToken = null;
    currentUser = null;
    guestMode = false;
    setSessionChrome();
    showAuthScreen();
    showAuthError('loginError', 'Your session expired. Sign in again.');
  }

  // ?demo=1 opens the sample home and skips the session check.
  // ?demo and ?demo=true do the same. ?demo=0 stays on sign-in.
  function wantsGuestDemo() {
    const params = new URLSearchParams(location.search);
    if (!params.has('demo')) return false;
    const value = (params.get('demo') || '').toLowerCase();
    return value === '' || value === '1' || value === 'true';
  }

  function clearDemoParam() {
    const url = new URL(location.href);
    if (!url.searchParams.has('demo')) return;
    url.searchParams.delete('demo');
    const next = url.pathname + url.search + url.hash;
    history.replaceState(null, '', next);
  }

  function enterGuestMode() {
    guestMode = true;
    authToken = null;
    currentUser = {
      display_name: 'Guest',
      email: 'Sample data only',
    };
    onAuthSuccess();
  }

  async function leaveSession() {
    const wasGuest = guestMode;
    guestMode = false;
    if (wasGuest) clearDemoParam();
    if (!wasGuest) {
      clearStoredSession();
      if (API_BASE) await logoutUser();
    }
    authToken = null;
    currentUser = null;
    hideToast();
    setSessionChrome();
    showAuthScreen();

    const loginFormEl = document.getElementById('loginForm');
    const registerFormEl = document.getElementById('registerForm');
    if (loginFormEl) loginFormEl.reset();
    if (registerFormEl) registerFormEl.reset();
    hideAuthError('loginError');
    hideAuthError('registerError');
    updatePasswordStrength('');
    showAuthTab('login');
    applyInviteFromUrl();
  }

  function showAuthError(containerId, message) {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.textContent = message;
    el.classList.add('visible');
  }

  function hideAuthError(containerId) {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.textContent = '';
    el.classList.remove('visible');
  }

  function setButtonLoading(btnId, loading) {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    if (loading) {
      btn.classList.add('loading');
      btn.disabled = true;
    } else {
      btn.classList.remove('loading');
      btn.disabled = false;
    }
  }

  // Password strength checker
  function getPasswordStrength(password) {
    if (!password || password.length < 8) return 'weak';
    const hasUpper = /[A-Z]/.test(password);
    const hasLower = /[a-z]/.test(password);
    const hasDigit = /[0-9]/.test(password);
    const hasSymbol = /[^A-Za-z0-9]/.test(password);
    const variety = [hasUpper, hasLower, hasDigit, hasSymbol].filter(Boolean).length;

    // Common weak passwords
    const common = ['password', '12345678', 'qwerty12', 'abcdefgh', 'letmein1', 'welcome1'];
    if (common.some(c => password.toLowerCase().includes(c))) return 'weak';

    if (password.length >= 12 && variety >= 3) return 'strong';
    if (password.length >= 8 && variety >= 2) return 'medium';
    return 'weak';
  }

  function updatePasswordStrength(password) {
    const container = document.getElementById('passwordStrength');
    if (!container) return;
    const fill = container.querySelector('.strength-fill');
    const label = container.querySelector('.strength-label');
    if (!fill || !label) return;

    if (!password) {
      container.classList.remove('visible');
      fill.removeAttribute('data-strength');
      label.removeAttribute('data-strength');
      label.textContent = '';
      return;
    }

    container.classList.add('visible');
    const strength = getPasswordStrength(password);
    fill.setAttribute('data-strength', strength);
    label.setAttribute('data-strength', strength);
    label.textContent = strength.charAt(0).toUpperCase() + strength.slice(1);
  }

  function initAuthUI() {
    // Tab switching
    document.querySelectorAll('.auth-tab').forEach(tab => {
      tab.addEventListener('click', () => showAuthTab(tab.dataset.tab));
    });

    // Password visibility toggles
    document.querySelectorAll('.password-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const input = btn.closest('.password-wrapper').querySelector('input');
        if (!input) return;
        const isPassword = input.type === 'password';
        input.type = isPassword ? 'text' : 'password';
        btn.classList.toggle('active', isPassword);
        btn.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
        // Switch icon
        if (isPassword) {
          btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
        } else {
          btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
        }
      });
    });

    // Password strength indicator
    const regPasswordInput = document.getElementById('regPassword');
    if (regPasswordInput) {
      regPasswordInput.addEventListener('input', () => {
        updatePasswordStrength(regPasswordInput.value);
      });
    }

    // Login form submit
    const loginForm = document.getElementById('loginForm');
    if (loginForm) {
      loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideAuthError('loginError');
        setButtonLoading('loginBtn', true);

        const email = document.getElementById('loginEmail').value.trim();
        const password = document.getElementById('loginPassword').value;

        const result = await loginUser(email, password);
        setButtonLoading('loginBtn', false);
        if (guestMode) return;

        if (!result.ok) {
          showAuthError('loginError', result.error);
          return;
        }

        authToken = result.data.token;
        currentUser = result.data.user;
        writeStoredSession(authToken, currentUser);
        onAuthSuccess();
      });
    }

    // Register form submit
    const registerForm = document.getElementById('registerForm');
    if (registerForm) {
      registerForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideAuthError('registerError');

        const displayName = document.getElementById('regName').value.trim();
        const email = document.getElementById('regEmail').value.trim();
        const password = document.getElementById('regPassword').value;
        const passwordConfirm = document.getElementById('regPasswordConfirm').value;
        const inviteCode = document.getElementById('regInvite').value.trim();

        // Client-side validation
        if (password.length < 8) {
          showAuthError('registerError', 'Password must be at least 8 characters.');
          return;
        }
        if (password !== passwordConfirm) {
          showAuthError('registerError', 'Passwords do not match.');
          return;
        }
        if (!inviteCode) {
          showAuthError('registerError', 'An invite code is required.');
          return;
        }

        setButtonLoading('registerBtn', true);

        const result = await registerUser(email, password, displayName, inviteCode);
        setButtonLoading('registerBtn', false);
        if (guestMode) return;

        if (!result.ok) {
          showAuthError('registerError', result.error || 'Could not create the account.');
          return;
        }

        authToken = result.data.token;
        currentUser = result.data.user;
        writeStoredSession(authToken, currentUser);
        onAuthSuccess();
      });
    }

    const tryDemoBtn = document.getElementById('tryDemoBtn');
    if (tryDemoBtn) tryDemoBtn.addEventListener('click', enterGuestMode);

    const exitDemoBtn = document.getElementById('exitDemoBtn');
    if (exitDemoBtn) exitDemoBtn.addEventListener('click', leaveSession);

    const signOutBtn = document.getElementById('signOutBtn');
    if (signOutBtn) signOutBtn.addEventListener('click', leaveSession);
  }

  function onAuthSuccess() {
    if (guestMode) {
      restoreSampleHome();
    } else {
      homeReady = false;
      homeLoadError = '';
      state.devices = [];
      state.rooms = [];
    }
    updateUserDisplay();
    setSessionChrome();
    hideAuthScreen();
    initDashboard();
  }

  // =============================================
  // STATE
  // =============================================
  const state = {
    currentView: 'dashboard',
    theme: 'dark',
    searchQuery: '',
    activeFilter: 'all',
    energyPeriod: 'daily',
    devices: [
      { id: 1, name: 'Main Light', room: 'Living Room', type: 'light', on: true, brightness: 80, colorTemp: 65, favorite: true },
      { id: 2, name: 'Floor Lamp', room: 'Living Room', type: 'light', on: false, brightness: 50, colorTemp: 50, favorite: false },
      { id: 3, name: 'Smart Speaker', room: 'Living Room', type: 'speaker', on: true, favorite: false },
      { id: 4, name: 'TV', room: 'Living Room', type: 'plug', on: false, powerDraw: 0, favorite: false },
      { id: 5, name: 'Ceiling Fan', room: 'Living Room', type: 'fan', on: true, speed: 'Med', favorite: false },
      { id: 6, name: 'Bedroom Fan', room: 'Bedroom', type: 'fan', on: true, speed: 'Low', favorite: true },
      { id: 7, name: 'Bedside Lamp', room: 'Bedroom', type: 'light', on: false, brightness: 40, colorTemp: 30, favorite: false },
      { id: 8, name: 'Smart Alarm', room: 'Bedroom', type: 'plug', on: true, powerDraw: 2, favorite: false },
      { id: 9, name: 'Kitchen Light', room: 'Kitchen', type: 'light', on: true, brightness: 100, colorTemp: 80, favorite: true },
      { id: 10, name: 'Coffee Maker', room: 'Kitchen', type: 'plug', on: false, powerDraw: 0, favorite: false },
      { id: 11, name: 'Dishwasher', room: 'Kitchen', type: 'plug', on: true, powerDraw: 120, favorite: false },
      { id: 12, name: 'Under-Cabinet LEDs', room: 'Kitchen', type: 'light', on: true, brightness: 60, colorTemp: 70, favorite: false },
      { id: 13, name: 'Exhaust Fan', room: 'Bathroom', type: 'fan', on: false, speed: 'Off', favorite: false },
      { id: 14, name: 'Vanity Light', room: 'Bathroom', type: 'light', on: false, brightness: 70, colorTemp: 60, favorite: false },
      { id: 15, name: 'Thermostat', room: 'Living Room', type: 'thermostat', on: true, temp: 72, mode: 'Auto', favorite: true },
      { id: 16, name: 'Smart Plug', room: 'Office', type: 'plug', on: true, powerDraw: 85, favorite: true },
      { id: 17, name: 'Front Door Lock', room: 'Hallway', type: 'lock', on: true, locked: true, favorite: true },
      { id: 18, name: 'Desk Lamp', room: 'Office', type: 'light', on: true, brightness: 90, colorTemp: 75, favorite: false },
      { id: 19, name: 'Monitor', room: 'Office', type: 'plug', on: true, powerDraw: 45, favorite: false },
      { id: 20, name: 'Air Purifier', room: 'Office', type: 'fan', on: false, speed: 'Off', favorite: false },
    ],
    rooms: [
      { name: 'Living Room', icon: 'sofa' },
      { name: 'Bedroom', icon: 'bed' },
      { name: 'Kitchen', icon: 'kitchen' },
      { name: 'Bathroom', icon: 'bath' },
      { name: 'Office', icon: 'office' },
      { name: 'Hallway', icon: 'door' },
    ],
    scenes: [
      { id: 1, name: 'Movie Night', emoji: '🎬', desc: 'Dims lights, closes blinds', actions: [
        { deviceId: 1, set: { on: true, brightness: 20 } },
        { deviceId: 2, set: { on: false } },
        { deviceId: 9, set: { on: false } },
        { deviceId: 18, set: { on: false } },
      ]},
      { id: 2, name: 'Good Morning', emoji: '☀️', desc: 'Lights on, coffee maker on', actions: [
        { deviceId: 1, set: { on: true, brightness: 100 } },
        { deviceId: 9, set: { on: true, brightness: 100 } },
        { deviceId: 10, set: { on: true } },
        { deviceId: 14, set: { on: true, brightness: 80 } },
      ]},
      { id: 3, name: 'Away Mode', emoji: '🔒', desc: 'All off, locks engaged', actions: [
        { deviceId: 1, set: { on: false } },
        { deviceId: 2, set: { on: false } },
        { deviceId: 9, set: { on: false } },
        { deviceId: 12, set: { on: false } },
        { deviceId: 18, set: { on: false } },
        { deviceId: 17, set: { locked: true } },
      ]},
      { id: 4, name: 'Bedtime', emoji: '🌙', desc: 'Lights off, fan on low', actions: [
        { deviceId: 1, set: { on: false } },
        { deviceId: 9, set: { on: false } },
        { deviceId: 12, set: { on: false } },
        { deviceId: 18, set: { on: false } },
        { deviceId: 6, set: { on: true, speed: 'Low' } },
      ]},
    ],
    automations: [
      { id: 1, name: 'Sunset Porch Lights', trigger: 'If sunset → Turn on porch lights', icon: 'sunset', enabled: true },
      { id: 2, name: 'Temperature Guard', trigger: 'If temp > 78°F → Turn on AC', icon: 'thermometer', enabled: true },
      { id: 3, name: 'Morning Routine', trigger: 'At 7:00 AM → Run "Good Morning" scene', icon: 'clock', enabled: true },
      { id: 4, name: 'Motion Night Light', trigger: 'If motion detected at night → Dim hallway light', icon: 'motion', enabled: false },
      { id: 5, name: 'Away Lock', trigger: 'If no motion for 30 min → Lock all doors', icon: 'lock', enabled: true },
      { id: 6, name: 'Energy Saver', trigger: 'If energy > 5 kWh → Notify and dim lights 20%', icon: 'energy', enabled: true },
    ],
    energyData: {
      daily: {
        labels: ['12am','3am','6am','9am','12pm','3pm','6pm','9pm'],
        data: [0.3, 0.2, 0.8, 1.5, 2.1, 2.4, 1.8, 1.2],
      },
      weekly: {
        labels: ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'],
        data: [14.2, 12.8, 15.1, 13.5, 16.2, 18.4, 11.8],
      },
      monthly: {
        labels: ['Week 1','Week 2','Week 3','Week 4'],
        data: [92, 88, 102, 78],
      },
    },
  };

  // =============================================
  // ICONS
  // =============================================
  const icons = {
    bulb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/></svg>',
    fan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 12c-1.5-4.5-5-7-8-6s-3 5 0 8c-4.5 1.5-7 5-6 8s5 3 8 0c1.5 4.5 5 7 8 6s3-5 0-8c4.5-1.5 7-5 6-8s-5-3-8 0z"/><circle cx="12" cy="12" r="2"/></svg>',
    thermo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/></svg>',
    plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a6 6 0 0 1-12 0V8z"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    unlock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
    speaker: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>',
    sofa: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v3"/><path d="M2 11v5a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v2H6v-2a2 2 0 0 0-4 0z"/><path d="M4 18v2"/><path d="M20 18v2"/></svg>',
    bed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/></svg>',
    kitchen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2v0a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3"/><path d="M18 15v7"/></svg>',
    bath: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16a1 1 0 0 1 1 1v3a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-3a1 1 0 0 1 1-1z"/><path d="M6 12V5a2 2 0 0 1 2-2h3"/><path d="M4 21v-1"/><path d="M20 21v-1"/></svg>',
    office: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/></svg>',
    door: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V6a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v14"/><path d="M2 20h20"/><path d="M14 12v.01"/></svg>',
    sunset: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 18a5 5 0 0 0-10 0"/><line x1="12" y1="9" x2="12" y2="2"/><line x1="4.22" y1="10.22" x2="5.64" y2="11.64"/><line x1="1" y1="18" x2="3" y2="18"/><line x1="21" y1="18" x2="23" y2="18"/><line x1="18.36" y1="11.64" x2="19.78" y2="10.22"/><line x1="23" y1="22" x2="1" y2="22"/><polyline points="16 5 12 9 8 5"/></svg>',
    thermometer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    motion: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    energy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10"/></svg>',
  };

  function getDeviceIcon(type) {
    const map = { light: 'bulb', fan: 'fan', thermostat: 'thermo', plug: 'plug', lock: 'lock', speaker: 'speaker' };
    return icons[map[type] || 'plug'] || icons.plug;
  }

  function getRoomIcon(iconName) {
    return icons[iconName] || icons.sofa;
  }

  // =============================================
  // THEME
  // =============================================
  function initTheme() {
    // Default to dark for this app
    state.theme = 'dark';
    document.documentElement.setAttribute('data-theme', 'dark');
    updateThemeIcon();
  }

  window.toggleTheme = function () {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    updateThemeIcon();
    // Re-render chart if on energy view
    if (state.currentView === 'energy') {
      renderEnergyChart();
    }
  };

  function updateThemeIcon() {
    const btn = document.getElementById('themeToggle');
    if (!btn) return;
    btn.innerHTML = state.theme === 'dark'
      ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>'
      : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    btn.setAttribute('aria-label', `Switch to ${state.theme === 'dark' ? 'light' : 'dark'} mode`);
  }

  // =============================================
  // SIDEBAR (mobile)
  // =============================================
  window.toggleSidebar = function () {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    sidebar.classList.toggle('open');
    overlay.classList.toggle('open');
  };

  window.closeSidebar = function () {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarOverlay').classList.remove('open');
  };

  // =============================================
  // ROUTING
  // =============================================
  // =============================================
  // SMART DEVICE STATE
  // =============================================
  let smartProviders = [];
  let connectModalProvider = null;

  const viewTitles = {
    dashboard: 'Dashboard',
    rooms: 'Rooms',
    devices: 'Devices',
    scenes: 'Scenes',
    automations: 'Automations',
    energy: 'Energy',
    settings: 'Settings',
    admin: 'Admin',
  };

  function navigateTo(view) {
    const adminOk = !guestMode && currentUser && currentUser.is_admin === true;
    if (view === 'admin' && !adminOk) view = 'dashboard';
    if (!viewTitles[view]) view = 'dashboard';
    state.currentView = view;

    // Update nav active state
    document.querySelectorAll('.nav-item').forEach(item => {
      item.classList.toggle('active', item.dataset.view === view);
    });

    // Update header title
    document.getElementById('headerTitle').textContent = viewTitles[view];

    // Show correct view
    document.querySelectorAll('.view').forEach(v => {
      v.classList.remove('active');
      v.style.display = 'none';
    });
    const activeView = document.getElementById('view-' + view);
    if (activeView) {
      activeView.style.display = 'block';
      // Trigger animation
      activeView.classList.remove('active');
      void activeView.offsetWidth; // force reflow
      activeView.classList.add('active');
    }

    // Close sidebar on mobile
    closeSidebar();

    // Scroll main to top
    document.querySelector('.main').scrollTop = 0;

    // Render view-specific content
    renderView(view);
  }

  function renderView(view) {
    switch (view) {
      case 'dashboard': renderDashboard(); break;
      case 'rooms': renderRoomsView(); break;
      case 'devices': renderDevicesView(); break;
      case 'scenes': renderScenesView(); break;
      case 'automations': renderAutomationsView(); break;
      case 'energy': renderEnergyView(); break;
      case 'settings': renderSettingsView(); break;
      case 'admin': loadAdminLists(); break;
    }
  }

  // Hash routing
  function handleHash() {
    const hash = window.location.hash.slice(1) || 'dashboard';
    navigateTo(hash);
  }

  window.addEventListener('hashchange', handleHash);

  // Nav item clicks
  document.querySelectorAll('.nav-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const view = item.dataset.view;
      window.location.hash = '#' + view;
    });
  });

  // =============================================
  // RENDER: DASHBOARD
  // =============================================
  function renderDashboard() {
    renderFavoriteDevices();
    renderRoomsScroll();
    renderScenesGrid();
    updateKPIs();
    updateWelcomeFacts();
    renderSparkline();
  }

  function updateKPIs() {
    const active = state.devices.filter(d => d.on).length;
    const total = state.devices.length;
    const kpi = document.getElementById('kpiActiveDevices');
    if (kpi) kpi.textContent = active + '/' + total;
    const live = document.getElementById('kpiActiveLive');
    if (live && !guestMode) live.textContent = total ? 'In your home' : 'No devices yet';
    updateClimateCards();

    const lightsOn = state.devices.filter(d => d.type === 'light' && d.on).length;
    const lightsOnEl = document.getElementById('lightsOnCount');
    if (lightsOnEl) lightsOnEl.textContent = lightsOn;
  }

  function updateWelcomeFacts() {
    const tempWrap = document.getElementById('welcomeTemp');
    const tempText = document.getElementById('welcomeTempText');
    const lockWrap = document.getElementById('welcomeLocks');
    const lockText = document.getElementById('welcomeLocksText');
    if (guestMode) {
      if (tempWrap) tempWrap.hidden = false;
      if (tempText) tempText.textContent = '72°F inside';
      if (lockWrap) lockWrap.hidden = false;
      if (lockText) lockText.textContent = 'All doors locked';
      return;
    }
    const thermos = state.devices.filter(d => d.type === 'thermostat' && d.temp != null);
    if (tempWrap) tempWrap.hidden = thermos.length === 0;
    if (tempText && thermos.length) tempText.textContent = thermos[0].temp + '°F inside';
    const locks = state.devices.filter(d => d.type === 'lock');
    if (lockWrap) lockWrap.hidden = locks.length === 0;
    if (lockText && locks.length) {
      const unlocked = locks.filter(d => d.locked === false).length;
      lockText.textContent = unlocked ? unlocked + ' unlocked' : 'All doors locked';
    }
  }

  function renderSparkline() {
    const canvas = document.getElementById('sparklineEnergy');
    if (!canvas || typeof Chart === 'undefined') return;
    const ctx = canvas.getContext('2d');

    // Destroy existing chart if any
    if (canvas._chart) canvas._chart.destroy();

    const accentColor = getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim();

    canvas._chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: state.energyData.daily.labels,
        datasets: [{
          data: state.energyData.daily.data,
          borderColor: accentColor || '#d4a050',
          backgroundColor: (accentColor || '#d4a050') + '22',
          borderWidth: 2,
          fill: true,
          tension: 0.4,
          pointRadius: 0,
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: { x: { display: false }, y: { display: false } },
        animation: { duration: 600, easing: 'easeOutQuart' },
      }
    });
  }

  // =============================================
  // RENDER: FAVORITE DEVICES
  // =============================================
  function renderFavoriteDevices() {
    const container = document.getElementById('favoriteDevices');
    const empty = document.getElementById('dashboardEmpty');
    const roomsBlock = document.getElementById('dashboardRoomsBlock');
    const block = document.getElementById('dashboardDevicesBlock');
    if (!container) return;
    const header = block ? block.querySelector('.section-header') : null;

    if (!guestMode && !homeReady) {
      if (empty) empty.innerHTML = '';
      if (roomsBlock) roomsBlock.hidden = true;
      return;
    }

    if (homeIsEmpty()) {
      container.innerHTML = '';
      if (header) header.hidden = true;
      if (roomsBlock) roomsBlock.hidden = true;
      if (empty) {
        empty.innerHTML = emptyHomeHtml();
        bindEmptyActions(empty);
      }
      return;
    }

    if (empty) empty.innerHTML = '';
    if (header) header.hidden = false;
    if (roomsBlock) roomsBlock.hidden = false;
    const favs = state.devices.filter(d => d.favorite);
    if (!favs.length) {
      container.innerHTML = '<p class="home-inline-note">Star a device to pin it here.</p>';
      return;
    }
    container.innerHTML = favs.map(d => renderDeviceCard(d)).join('');
    attachDeviceListeners(container);
  }

  function favoriteButton(d, key) {
    if (guestMode) return '';
    if (d.source === 'smart' && !smartFavoriteSupported) return '';
    const on = !!d.favorite;
    return `<button type="button" class="favorite-btn${on ? ' on' : ''}" data-favorite-key="${key}" aria-pressed="${on ? 'true' : 'false'}" aria-label="${on ? 'Remove from favorites' : 'Add to favorites'}">${on ? '★' : '☆'}</button>`;
  }

  function renderDeviceCard(d) {
    const onClass = d.on ? ' on' : '';
    const offlineClass = d.online === false ? ' offline' : '';
    const key = escapeHtml(d.key);
    const name = escapeHtml(d.name);
    let controls = '';

    if (d.source !== 'smart' && d.type === 'fan') {
      const speeds = ['Low', 'Med', 'High'];
      controls = `
        <div class="device-controls">
          <div class="speed-selector">
            ${speeds.map(s => `<button class="speed-btn${d.speed === s ? ' active' : ''}" data-device-key="${key}" data-speed="${s}">${s}</button>`).join('')}
          </div>
        </div>`;
    } else if (d.source !== 'smart' && d.type === 'thermostat') {
      const modes = ['Heat', 'Cool', 'Auto'];
      controls = `
        <div class="device-controls">
          <div class="thermostat-control">
            <button class="temp-btn" data-device-key="${key}" data-temp-dir="down" aria-label="Decrease temperature">−</button>
            <div class="temp-display">${escapeHtml(d.temp)}°F</div>
            <button class="temp-btn" data-device-key="${key}" data-temp-dir="up" aria-label="Increase temperature">+</button>
          </div>
          <div class="mode-selector">
            ${modes.map(m => `<button class="mode-btn${d.mode === m ? ' active' : ''}" data-device-key="${key}" data-mode="${escapeHtml(m)}">${escapeHtml(m)}</button>`).join('')}
          </div>
        </div>`;
    } else if (d.source !== 'smart' && d.type === 'plug') {
      controls = `
        <div class="power-draw">
          ${icons.energy}
          <span>${d.on ? escapeHtml(d.powerDraw || 0) + 'W' : '0W'}</span>
        </div>`;
    } else if (d.source !== 'smart' && d.type === 'lock') {
      const locked = d.locked !== false;
      controls = `
        <div class="lock-status ${locked ? 'locked' : 'unlocked'}">
          ${locked ? icons.lock : icons.unlock}
          <span>${locked ? 'Locked' : 'Unlocked'}</span>
        </div>`;
    } else if (d.type === 'light' || d.source === 'smart') {
      controls = `
        <div class="device-controls">
          <div class="slider-control">
            <label>Brightness</label>
            <input type="range" min="0" max="100" value="${Number(d.brightness) || 0}" data-device-key="${key}" data-prop="brightness" aria-label="Brightness for ${name}">
            <span class="slider-value">${Number(d.brightness) || 0}%</span>
          </div>
        </div>`;
    }

    let assign = '';
    if (!guestMode && d.source === 'smart') {
      const roomValue = d.room === 'Unassigned' ? '' : escapeHtml(d.room || '');
      assign = `
        <div class="device-assign">
          <label class="sr-only" for="room-${key}">Room for ${name}</label>
          <input class="device-room-input" id="room-${key}" data-room-key="${key}" value="${roomValue}" placeholder="Set a room" maxlength="100">
          ${favoriteButton(d, key)}
        </div>`;
    } else {
      const star = favoriteButton(d, key);
      if (star) assign = `<div class="device-assign">${star}</div>`;
    }

    let provider = '';
    if (d.provider) {
      const providerClass = d.provider === 'govee' || d.provider === 'lifx' ? d.provider : 'other';
      const providerLabel = escapeHtml(d.provider.charAt(0).toUpperCase() + d.provider.slice(1));
      provider = `<div class="provider-badge ${providerClass}">${providerLabel}</div>`;
    }

    return `
      <div class="device-card${onClass}${offlineClass}" data-device-key="${key}">
        <div class="device-card-header">
          <div class="device-icon">${getDeviceIcon(d.type)}</div>
          <div class="toggle-switch${d.on ? ' on' : ''}" data-device-key="${key}" role="switch" aria-checked="${d.on ? 'true' : 'false'}" aria-label="Toggle ${name}" tabindex="0"></div>
        </div>
        <div class="device-name">${name}</div>
        <div class="device-room">${escapeHtml(d.room || 'Unassigned')}</div>
        ${provider}
        <div class="device-status">${escapeHtml(getStatusText(d))}</div>
        ${controls}
        ${assign}
      </div>`;
  }

  function getStatusText(d) {
    if (d.online === false) return 'Offline';
    if (!d.on) return 'Off';
    switch (d.type) {
      case 'light': return 'On · ' + (d.brightness || 0) + '%';
      case 'fan': return 'On · ' + (d.speed || '');
      case 'thermostat': return d.temp + '°F · ' + (d.mode || '');
      case 'plug': return 'On · ' + (d.powerDraw || 0) + 'W';
      case 'lock': return d.locked !== false ? 'Locked' : 'Unlocked';
      case 'speaker': return 'Playing';
      default: return d.source === 'smart' ? 'On · ' + (d.brightness || 0) + '%' : 'On';
    }
  }

  function attachDeviceListeners(container) {
    container.querySelectorAll('.toggle-switch[data-device-key]').forEach(toggle => {
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const device = findDeviceByKey(toggle.dataset.deviceKey);
        if (device) updateDevice(device, { on: !device.on });
      });
      toggle.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle.click();
        }
      });
    });

    container.querySelectorAll('input[type="range"][data-prop="brightness"]').forEach(slider => {
      slider.addEventListener('input', (e) => {
        const device = findDeviceByKey(slider.dataset.deviceKey);
        if (!device) return;
        device.brightness = parseInt(e.target.value, 10);
        const valueEl = slider.parentElement.querySelector('.slider-value');
        if (valueEl) valueEl.textContent = device.brightness + '%';
        const card = slider.closest('.device-card');
        if (card) {
          const statusEl = card.querySelector('.device-status');
          if (statusEl) statusEl.textContent = getStatusText(device);
        }
      });
      slider.addEventListener('change', (e) => {
        const device = findDeviceByKey(slider.dataset.deviceKey);
        if (!device) return;
        updateDevice(device, { brightness: parseInt(e.target.value, 10) }, { render: false });
      });
    });

    container.querySelectorAll('.speed-btn[data-speed]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const device = findDeviceByKey(btn.dataset.deviceKey);
        if (device) updateDevice(device, { speed: btn.dataset.speed });
      });
    });

    container.querySelectorAll('.temp-btn[data-temp-dir]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const device = findDeviceByKey(btn.dataset.deviceKey);
        if (!device) return;
        const next = btn.dataset.tempDir === 'up' ? Number(device.temp) + 1 : Number(device.temp) - 1;
        updateDevice(device, { temp: next });
      });
    });

    container.querySelectorAll('.mode-btn[data-mode]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const device = findDeviceByKey(btn.dataset.deviceKey);
        if (device) updateDevice(device, { mode: btn.dataset.mode });
      });
    });

    container.querySelectorAll('.lock-status').forEach(lockEl => {
      lockEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const card = lockEl.closest('.device-card');
        if (!card) return;
        const device = findDeviceByKey(card.dataset.deviceKey);
        if (device && device.type === 'lock') updateDevice(device, { locked: !device.locked });
      });
      lockEl.style.cursor = 'pointer';
    });

    container.querySelectorAll('[data-favorite-key]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const device = findDeviceByKey(btn.dataset.favoriteKey);
        if (device) updateDevice(device, { favorite: !device.favorite });
      });
    });

    container.querySelectorAll('[data-room-key]').forEach(input => {
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          input.blur();
        }
      });
      input.addEventListener('change', () => {
        const device = findDeviceByKey(input.dataset.roomKey);
        if (!device) return;
        const room = input.value.trim();
        const next = room || 'Unassigned';
        if (next === device.room) return;
        updateDevice(device, { room: room });
      });
    });
  }

  function refreshAllViews() {
    // Refresh current view content
    renderView(state.currentView);
    updateKPIs();
  }

  // =============================================
  // RENDER: ROOMS SCROLL (dashboard)
  // =============================================
  function renderRoomsScroll() {
    const container = document.getElementById('roomsScroll');
    if (!container) return;
    container.innerHTML = state.rooms.map(room => {
      const devicesInRoom = state.devices.filter(d => d.room === room.name);
      const activeCount = devicesInRoom.filter(d => d.on).length;
      return `
        <div class="room-card" onclick="window.location.hash='#rooms'" tabindex="0" role="button" aria-label="${escapeHtml(room.name)}: ${devicesInRoom.length} devices, ${activeCount} active">
          <div class="room-card-icon">${getRoomIcon(room.icon)}</div>
          <div class="room-card-name">${escapeHtml(room.name)}</div>
          <div class="room-card-meta">${devicesInRoom.length} devices · <span class="active-count">${activeCount} active</span></div>
        </div>`;
    }).join('');
  }

  // =============================================
  // RENDER: SCENES GRID (dashboard)
  // =============================================
  function renderScenesGrid() {
    const container = document.getElementById('scenesGrid');
    if (!container) return;
    container.innerHTML = state.scenes.map(scene => `
      <div class="scene-card" data-scene="${scene.id}" tabindex="0" role="button" aria-label="Activate ${scene.name}">
        <div class="scene-icon">${scene.emoji}</div>
        <div class="scene-name">${scene.name}</div>
        <div class="scene-desc">${scene.desc}</div>
      </div>`
    ).join('');

    container.querySelectorAll('.scene-card').forEach(card => {
      card.addEventListener('click', () => activateScene(parseInt(card.dataset.scene)));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activateScene(parseInt(card.dataset.scene));
        }
      });
    });
  }

  function activateScene(sceneId) {
    const scene = state.scenes.find(s => s.id === sceneId);
    if (!scene) return;

    // Animate scene card
    const card = document.querySelector(`.scene-card[data-scene="${sceneId}"]`);
    if (card) {
      card.classList.add('activating');
      setTimeout(() => card.classList.remove('activating'), 800);
    }

    if (!guestMode) {
      showToast('Scenes are still a sample. Your devices were not changed.', 'info');
      return;
    }

    // Apply scene actions to the in-memory sample home only.
    scene.actions.forEach(action => {
      const device = findDeviceByKey('local:' + action.deviceId);
      if (device) Object.assign(device, action.set);
    });

    // Refresh
    setTimeout(() => refreshAllViews(), 300);
  }

  // =============================================
  // RENDER: ROOMS VIEW
  // =============================================
  function renderRoomsView() {
    const container = document.getElementById('roomsViewGrid');
    const empty = document.getElementById('roomsEmpty');
    if (!container) return;
    if (!guestMode && !homeReady) {
      container.innerHTML = '<p class="home-inline-note">Loading your rooms…</p>';
      if (empty) empty.innerHTML = '';
      return;
    }
    if (homeIsEmpty()) {
      container.innerHTML = '';
      if (empty) {
        empty.innerHTML = emptyHomeHtml();
        bindEmptyActions(empty);
      }
      return;
    }
    if (empty) empty.innerHTML = '';
    container.innerHTML = state.rooms.map(room => {
      const devicesInRoom = state.devices.filter(d => d.room === room.name);
      const activeCount = devicesInRoom.filter(d => d.on).length;
      return `
        <div class="room-detail-card" tabindex="0">
          <div class="room-detail-header">
            <div class="room-detail-icon">${getRoomIcon(room.icon)}</div>
            <div>
              <div class="room-detail-name">${escapeHtml(room.name)}</div>
              <div class="room-detail-count">${devicesInRoom.length} devices · ${activeCount} active</div>
            </div>
          </div>
          <div class="room-devices-list">
            ${devicesInRoom.map(d => `
              <div class="room-device-item">
                <div class="device-mini-name">
                  ${getDeviceIcon(d.type)}
                  ${escapeHtml(d.name)}
                </div>
                <div class="status-dot${d.on ? ' on' : ''}"></div>
              </div>
            `).join('')}
          </div>
        </div>`;
    }).join('');
  }

  // =============================================
  // RENDER: DEVICES VIEW
  // =============================================
  function renderDevicesView() {
    const empty = document.getElementById('devicesEmpty');
    const filters = document.getElementById('filterBar');
    const grid = document.getElementById('allDevicesGrid');
    if (!guestMode && !homeReady) {
      if (empty) empty.innerHTML = '';
      if (filters) filters.hidden = true;
      if (grid) grid.innerHTML = '<p class="home-inline-note">Loading your devices…</p>';
      return;
    }
    if (homeIsEmpty()) {
      if (filters) filters.hidden = true;
      if (grid) grid.innerHTML = '';
      if (empty) {
        empty.innerHTML = emptyHomeHtml();
        bindEmptyActions(empty);
      }
      return;
    }
    if (empty) empty.innerHTML = '';
    if (filters) filters.hidden = false;
    renderFilterBar();
    renderAllDevices();
  }

  function renderFilterBar() {
    const container = document.getElementById('filterBar');
    if (!container) return;
    const types = ['all', 'light', 'fan', 'thermostat', 'plug', 'lock', 'speaker'];
    const labels = { all: 'All', light: 'Lights', fan: 'Fans', thermostat: 'Thermostat', plug: 'Plugs', lock: 'Locks', speaker: 'Speakers' };

    // Room filters
    const rooms = ['all', ...state.rooms.map(r => r.name)];

    container.innerHTML = types.map(t =>
      `<button class="filter-btn${state.activeFilter === t ? ' active' : ''}" data-filter="${t}">${labels[t] || t}</button>`
    ).join('');

    container.querySelectorAll('.filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeFilter = btn.dataset.filter;
        renderDevicesView();
      });
    });
  }

  function renderAllDevices() {
    const container = document.getElementById('allDevicesGrid');
    if (!container) return;

    let filtered = state.devices;
    if (state.activeFilter !== 'all') {
      filtered = filtered.filter(d => d.type === state.activeFilter);
    }
    if (state.searchQuery) {
      const q = state.searchQuery.toLowerCase();
      filtered = filtered.filter(d =>
        d.name.toLowerCase().includes(q) || d.room.toLowerCase().includes(q)
      );
    }

    container.innerHTML = filtered.map(d => renderDeviceCard(d)).join('');
    attachDeviceListeners(container);
  }

  // =============================================
  // RENDER: SCENES VIEW
  // =============================================
  function renderScenesView() {
    const container = document.getElementById('scenesViewGrid');
    if (!container) return;
    container.innerHTML = state.scenes.map(scene => {
      const deviceNames = guestMode ? scene.actions.map(a => {
        const dev = findDeviceByKey('local:' + a.deviceId);
        return dev ? `${dev.name}: ${Object.entries(a.set).map(([k,v]) => `${k}=${v}`).join(', ')}` : '';
      }).filter(Boolean) : [];

      return `
        <div class="scene-detail-card" tabindex="0">
          <div class="scene-detail-header">
            <span class="scene-detail-emoji">${scene.emoji}</span>
            <span class="scene-detail-name">${scene.name}</span>
          </div>
          <div class="scene-detail-desc">${scene.desc}</div>
          <div class="scene-devices-list">
            ${deviceNames.map(n => `<div class="scene-device-item">· ${escapeHtml(n)}</div>`).join('')}
          </div>
          <button class="scene-activate-btn" data-scene="${scene.id}">Activate</button>
        </div>`;
    }).join('');

    container.querySelectorAll('.scene-activate-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        activateScene(parseInt(btn.dataset.scene));
      });
    });
  }

  // =============================================
  // RENDER: AUTOMATIONS VIEW
  // =============================================
  function renderAutomationsView() {
    const container = document.getElementById('automationList');
    if (!container) return;
    container.innerHTML = state.automations.map(auto => `
      <div class="automation-card">
        <div class="automation-icon">${icons[auto.icon] || icons.energy}</div>
        <div class="automation-info">
          <div class="automation-name">${auto.name}</div>
          <div class="automation-trigger">${auto.trigger}</div>
        </div>
        <div class="toggle-switch${auto.enabled ? ' on' : ''}" data-automation="${auto.id}" role="switch" aria-checked="${auto.enabled}" aria-label="Toggle ${auto.name}" tabindex="0"></div>
      </div>`
    ).join('');

    container.querySelectorAll('.toggle-switch[data-automation]').forEach(toggle => {
      toggle.addEventListener('click', () => {
        const id = parseInt(toggle.dataset.automation);
        const auto = state.automations.find(a => a.id === id);
        if (auto) {
          auto.enabled = !auto.enabled;
          renderAutomationsView();
        }
      });
      toggle.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle.click();
        }
      });
    });
  }

  // =============================================
  // RENDER: ENERGY VIEW
  // =============================================
  let energyChartInstance = null;

  function renderEnergyView() {
    renderEnergyChart();
    renderEnergyBreakdown();
    attachChartTabs();
  }

  function renderEnergyChart() {
    if (typeof Chart === 'undefined') return;
    const canvas = document.getElementById('energyChart');
    if (!canvas) return;

    if (energyChartInstance) energyChartInstance.destroy();

    const period = state.energyPeriod;
    const data = state.energyData[period];
    const isDark = state.theme === 'dark';

    const accentColor = getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() || '#d4a050';
    const textMuted = getComputedStyle(document.documentElement).getPropertyValue('--color-text-muted').trim() || '#888';
    const divider = getComputedStyle(document.documentElement).getPropertyValue('--color-divider').trim() || '#333';

    energyChartInstance = new Chart(canvas.getContext('2d'), {
      type: 'bar',
      data: {
        labels: data.labels,
        datasets: [{
          label: period === 'daily' ? 'kWh' : period === 'weekly' ? 'kWh' : 'kWh',
          data: data.data,
          backgroundColor: accentColor + (isDark ? '99' : '88'),
          borderColor: accentColor,
          borderWidth: 1,
          borderRadius: 6,
          borderSkipped: false,
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: isDark ? 'rgba(30,30,40,0.95)' : 'rgba(255,255,255,0.95)',
            titleColor: isDark ? '#fff' : '#222',
            bodyColor: isDark ? '#ccc' : '#555',
            borderColor: divider,
            borderWidth: 1,
            cornerRadius: 8,
            padding: 12,
          },
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: textMuted, font: { family: "'DM Sans'" } },
          },
          y: {
            grid: { color: divider + '44' },
            ticks: { color: textMuted, font: { family: "'DM Sans'" } },
            beginAtZero: true,
          },
        },
        animation: { duration: 600, easing: 'easeOutQuart' },
      }
    });
  }

  function attachChartTabs() {
    document.querySelectorAll('.chart-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        state.energyPeriod = tab.dataset.period;
        document.querySelectorAll('.chart-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        renderEnergyChart();
      });
    });
  }

  function renderEnergyBreakdown() {
    const container = document.getElementById('energyBreakdown');
    if (!container) return;

    const breakdown = [
      { name: 'Lighting', kwh: '0.8 kWh', cost: '$0.52', icon: 'bulb' },
      { name: 'HVAC', kwh: '0.9 kWh', cost: '$0.59', icon: 'thermo' },
      { name: 'Kitchen', kwh: '0.4 kWh', cost: '$0.26', icon: 'kitchen' },
      { name: 'Office', kwh: '0.2 kWh', cost: '$0.13', icon: 'office' },
      { name: 'Entertainment', kwh: '0.05 kWh', cost: '$0.03', icon: 'speaker' },
      { name: 'Other', kwh: '0.05 kWh', cost: '$0.03', icon: 'plug' },
    ];

    container.innerHTML = breakdown.map(b => `
      <div class="breakdown-item">
        <div class="b-icon">${icons[b.icon] || icons.plug}</div>
        <div class="b-info">
          <div class="b-name">${b.name}</div>
          <div class="b-kwh">${b.kwh}</div>
        </div>
        <div class="b-cost">${b.cost}</div>
      </div>`
    ).join('');
  }

  // =============================================
  // SEARCH
  // =============================================

  // =============================================
  // SMART DEVICE API CALLS
  // =============================================

  function integrationsNeedAccount() {
    return guestMode || !API_BASE;
  }

  function defaultSmartProviders() {
    return [
      { id: 'govee', name: 'Govee', description: 'Smart LED lights, strips, and home devices', key_label: 'Govee API Key', key_hint: 'Find at https://developer.govee.com — free tier available', connected: false },
      { id: 'lifx', name: 'LIFX', description: 'Smart WiFi light bulbs and strips', key_label: 'LIFX Personal Access Token', key_hint: 'Generate at https://cloud.lifx.com/settings', connected: false },
    ];
  }

  async function loadSmartProviders() {
    if (integrationsNeedAccount()) {
      smartProviders = defaultSmartProviders();
      return smartProviders;
    }
    const result = await apiRequest('/smart/providers', { method: 'GET' });
    if (result.ok && result.data && result.data.providers) {
      smartProviders = result.data.providers;
    } else {
      smartProviders = defaultSmartProviders();
    }
    return smartProviders;
  }

  async function connectProvider(provider, apiKey) {
    if (integrationsNeedAccount()) return offlineResult(DEMO_INTEGRATION_MESSAGE);
    return apiRequest('/smart/connect', {
      method: 'POST',
      body: JSON.stringify({ provider, api_key: apiKey }),
    });
  }

  async function disconnectProvider(provider) {
    if (integrationsNeedAccount()) return offlineResult(DEMO_INTEGRATION_MESSAGE);
    return apiRequest('/smart/disconnect', {
      method: 'POST',
      body: JSON.stringify({ provider }),
    });
  }

  async function loadSmartDevices() {
    if (integrationsNeedAccount()) return [];
    await loadHomeDevices();
    return state.devices.filter(d => d.source === 'smart');
  }

  async function syncSmartDevices(provider) {
    if (integrationsNeedAccount()) {
      showToast(DEMO_INTEGRATION_MESSAGE, 'info');
      return offlineResult(DEMO_INTEGRATION_MESSAGE);
    }
    const body = provider ? { provider: provider } : {};
    const result = await apiRequest('/smart/sync', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (guestMode) return result;
    if (result.status === 404) {
      showToast("Device sync isn't available on the server yet.", 'info');
      return result;
    }
    if (!result.ok) {
      showToast(result.error || 'Sync failed', 'error');
      return result;
    }
    showToast((result.data && result.data.message) || 'Devices synced', 'success');
    if (result.data && Array.isArray(result.data.devices)) {
      replaceSmartDevices(result.data.devices);
      refreshAllViews();
    } else {
      await loadHomeDevices();
    }
    return result;
  }

  // =============================================
  // TOAST NOTIFICATIONS
  // =============================================
  function hideToast() {
    const toast = document.querySelector('.toast-notification');
    if (!toast) return;
    clearTimeout(toast._timeout);
    toast.classList.remove('show');
  }

  function showToast(message, type) {
    let toast = document.querySelector('.toast-notification');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'toast-notification';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.className = 'toast-notification ' + (type || '');
    // Force reflow
    void toast.offsetWidth;
    toast.classList.add('show');
    clearTimeout(toast._timeout);
    toast._timeout = setTimeout(() => {
      toast.classList.remove('show');
    }, 4000);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // =============================================
  // RENDER: SETTINGS VIEW (Smart Integrations)
  // =============================================
  function updateIntegrationCopy() {
    const desc = document.getElementById('smartIntegrationsDesc');
    const note = document.getElementById('guestIntegrationNote');
    const demo = integrationsNeedAccount();
    if (desc) desc.hidden = demo;
    if (note) note.hidden = !demo;
  }

  async function renderSettingsView() {
    updateIntegrationCopy();
    try {
      await loadSmartProviders();
    } catch (e) {
      smartProviders = defaultSmartProviders();
    }
    renderSmartProvidersGrid();
    initSmartConnectModal();
    initSyncAllButton();
  }

  function renderSmartProvidersGrid() {
    const container = document.getElementById('smartProvidersGrid');
    if (!container) return;

    const demo = integrationsNeedAccount();
    container.innerHTML = smartProviders.map(p => {
      const connClass = p.connected ? ' connected' : '';
      const statusHtml = p.connected
        ? `<div class="smart-provider-status"><span class="status-indicator connected"></span> Connected${p.last_sync ? ' · Last synced: ' + formatRelativeTime(p.last_sync) : ''}</div>`
        : `<div class="smart-provider-status"><span class="status-indicator"></span> Not connected</div>`;

      const actionsHtml = p.connected
        ? `<div class="smart-provider-actions">
             <button class="btn-connect-provider reconnect" data-provider-action="reconnect" data-provider="${p.id}">Update Key</button>
             <button class="btn-connect-provider disconnect" data-provider-action="disconnect" data-provider="${p.id}">Disconnect</button>
           </div>`
        : `<div class="smart-provider-actions">
             <button class="btn-connect-provider ${demo ? 'needs-account' : 'connect'}" data-provider-action="connect" data-provider="${p.id}">${demo ? 'Needs account' : 'Connect'}</button>
           </div>`;

      return `
        <div class="smart-provider-card${connClass}">
          <div class="smart-provider-header">
            <div class="smart-provider-logo ${p.id}">${p.name.charAt(0)}</div>
            <div class="smart-provider-info">
              <div class="smart-provider-name">${p.name}</div>
              <div class="smart-provider-desc">${p.description}</div>
            </div>
          </div>
          ${statusHtml}
          ${actionsHtml}
        </div>`;
    }).join('');

    // Attach provider button listeners
    container.querySelectorAll('[data-provider-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const provider = btn.dataset.provider;
        const action = btn.dataset.providerAction;
        if (action === 'connect' || action === 'reconnect') {
          if (integrationsNeedAccount()) {
            showToast(DEMO_INTEGRATION_MESSAGE, 'info');
            return;
          }
          openConnectModal(provider);
        } else if (action === 'disconnect') {
          if (integrationsNeedAccount()) {
            showToast(DEMO_INTEGRATION_MESSAGE, 'info');
            return;
          }
          handleDisconnect(provider);
        }
      });
    });
  }

  function formatRelativeTime(dateStr) {
    if (!dateStr) return '';
    try {
      const d = new Date(dateStr + 'Z');
      const now = new Date();
      const diffMs = now - d;
      const diffMin = Math.floor(diffMs / 60000);
      if (diffMin < 1) return 'just now';
      if (diffMin < 60) return `${diffMin}m ago`;
      const diffHrs = Math.floor(diffMin / 60);
      if (diffHrs < 24) return `${diffHrs}h ago`;
      const diffDays = Math.floor(diffHrs / 24);
      return `${diffDays}d ago`;
    } catch (e) {
      return dateStr;
    }
  }

  function openConnectModal(provider) {
    const modal = document.getElementById('smartConnectModal');
    const titleEl = document.getElementById('modalProviderTitle');
    const hintEl = document.getElementById('modalProviderHint');
    const keyLabel = document.getElementById('modalKeyLabel');
    const iconEl = document.getElementById('modalProviderIcon');
    const input = document.getElementById('smartApiKeyInput');
    const errorEl = document.getElementById('smartConnectError');

    const prov = smartProviders.find(p => p.id === provider);
    if (!prov) return;

    connectModalProvider = provider;

    titleEl.textContent = `Connect ${prov.name}`;
    hintEl.textContent = prov.key_hint || '';
    keyLabel.textContent = prov.key_label || 'API Key';
    iconEl.className = `smart-connect-icon smart-provider-logo ${provider}`;
    iconEl.textContent = prov.name.charAt(0);
    input.value = '';
    errorEl.textContent = '';
    errorEl.classList.remove('visible');

    modal.style.display = '';
  }

  function closeConnectModal() {
    const modal = document.getElementById('smartConnectModal');
    if (modal) modal.style.display = 'none';
    connectModalProvider = null;
  }

  function initSmartConnectModal() {
    const modal = document.getElementById('smartConnectModal');
    const closeBtn = document.getElementById('smartConnectClose');
    const cancelBtn = document.getElementById('smartConnectCancel');
    const form = document.getElementById('smartConnectForm');
    const errorEl = document.getElementById('smartConnectError');

    if (closeBtn) closeBtn.onclick = closeConnectModal;
    if (cancelBtn) cancelBtn.onclick = closeConnectModal;

    // Close on backdrop click
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeConnectModal();
      });
    }

    // Password toggle for API key
    const toggleBtns = modal ? modal.querySelectorAll('.password-toggle') : [];
    toggleBtns.forEach(btn => {
      btn.onclick = () => {
        const input = btn.closest('.password-wrapper').querySelector('input');
        if (!input) return;
        const isPassword = input.type === 'password';
        input.type = isPassword ? 'text' : 'password';
      };
    });

    if (form) {
      form.onsubmit = async (e) => {
        e.preventDefault();
        errorEl.textContent = '';
        errorEl.classList.remove('visible');

        const apiKey = document.getElementById('smartApiKeyInput').value.trim();
        if (!apiKey || apiKey.length < 10) {
          errorEl.textContent = 'Please enter a valid API key.';
          errorEl.classList.add('visible');
          return;
        }

        setButtonLoading('smartConnectBtn', true);

        const result = await connectProvider(connectModalProvider, apiKey);

        setButtonLoading('smartConnectBtn', false);

        if (!result.ok) {
          errorEl.textContent = result.error || 'Connection failed';
          errorEl.classList.add('visible');
          return;
        }

        showToast(`${result.data.message} (${result.data.devices_found} devices found)`, 'success');
        closeConnectModal();

        // Refresh providers and smart devices
        await loadSmartProviders();
        renderSmartProvidersGrid();
        await loadSmartDevices();
      };
    }
  }

  async function handleDisconnect(provider) {
    const prov = smartProviders.find(p => p.id === provider);
    if (!prov) return;

    // Simple confirmation
    const confirmed = confirm(`Disconnect from ${prov.name}? This will remove all synced devices from this provider.`);
    if (!confirmed) return;

    const result = await disconnectProvider(provider);
    if (result.ok) {
      showToast(result.data.message || 'Disconnected', 'success');
      state.devices = state.devices.filter(d => !(d.source === 'smart' && d.provider === provider));
      syncRoomsFromDevices();
      refreshAllViews();
      await loadSmartProviders();
      renderSmartProvidersGrid();
    } else {
      showToast(result.error || 'Disconnect failed', 'error');
    }
  }

  function initSyncAllButton() {
    const syncBtn = document.getElementById('syncAllBtn');
    if (syncBtn) {
      syncBtn.onclick = async () => {
        syncBtn.classList.add('syncing');
        await syncSmartDevices();
        syncBtn.classList.remove('syncing');
        // Refresh providers to update last_sync time
        await loadSmartProviders();
        renderSmartProvidersGrid();
      };
    }
  }

  const searchInput = document.getElementById('searchInput');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      if (state.currentView === 'devices') {
        renderAllDevices();
      } else if (state.searchQuery.length > 0) {
        // Navigate to devices view and filter
        window.location.hash = '#devices';
      }
    });
  }

  // =============================================
  // SKELETON LOADING SIMULATION
  // =============================================
  function showSkeleton() {
    const container = document.getElementById('favoriteDevices');
    if (!container) return;
    container.innerHTML = Array(6).fill(0).map(() => `
      <div class="device-card" style="pointer-events:none;">
        <div class="device-card-header">
          <div class="device-icon skeleton" style="width:44px;height:44px;"></div>
          <div class="skeleton" style="width:44px;height:24px;border-radius:9999px;"></div>
        </div>
        <div class="skeleton skeleton-text" style="width:70%;"></div>
        <div class="skeleton skeleton-text" style="width:50%;"></div>
        <div class="skeleton skeleton-text" style="width:40%;margin-top:var(--space-2);"></div>
      </div>
    `).join('');
  }

  // =============================================
  // DASHBOARD INIT (called after auth success)
  // =============================================
  const ROOM_ICONS = {
    'Living Room': 'sofa',
    Bedroom: 'bed',
    Kitchen: 'kitchen',
    Bathroom: 'bath',
    Office: 'office',
    Hallway: 'door',
    Unassigned: 'plug',
  };

  function ensureSampleSnapshot() {
    if (sampleSnapshot) return;
    sampleSnapshot = {
      devices: state.devices.map(d => Object.assign({}, d, {
        key: 'local:' + d.id,
        source: 'local',
        online: true,
        provider: null,
        model: '',
        favoriteKnown: true,
      })),
      rooms: state.rooms.map(r => Object.assign({}, r)),
    };
  }

  function restoreSampleHome() {
    ensureSampleSnapshot();
    state.devices = sampleSnapshot.devices.map(d => Object.assign({}, d));
    state.rooms = sampleSnapshot.rooms.map(r => Object.assign({}, r));
    homeReady = true;
    homeLoadError = '';
  }

  function mapLocalDevice(row) {
    return {
      key: 'local:' + row.id,
      source: 'local',
      id: row.id,
      name: row.name || 'Device',
      room: (row.room && String(row.room).trim()) || 'Unassigned',
      type: row.type || 'plug',
      on: !!row.is_on,
      brightness: row.brightness == null ? 0 : row.brightness,
      colorTemp: row.color_temp == null ? 50 : row.color_temp,
      speed: row.speed || 'Off',
      temp: row.temp == null ? 72 : row.temp,
      mode: row.mode || 'Auto',
      powerDraw: row.power_draw || 0,
      locked: !(row.locked === false || row.locked === 0),
      favorite: !!row.favorite,
      favoriteKnown: true,
      provider: null,
      model: '',
      online: true,
    };
  }

  function mapSmartDevice(row) {
    const hasFavorite = Object.prototype.hasOwnProperty.call(row, 'favorite');
    const room = row.room && String(row.room).trim();
    return {
      key: 'smart:' + row.id,
      source: 'smart',
      id: row.id,
      name: row.name || 'Smart device',
      room: room || 'Unassigned',
      type: row.type || 'light',
      on: !!row.is_on,
      brightness: row.brightness == null ? 0 : row.brightness,
      colorTemp: row.color_temp == null ? 50 : row.color_temp,
      speed: row.speed || 'Off',
      temp: row.temp == null ? 72 : row.temp,
      mode: row.mode || 'Auto',
      powerDraw: row.power_draw || 0,
      locked: !(row.locked === false || row.locked === 0),
      favorite: hasFavorite ? !!row.favorite : false,
      favoriteKnown: hasFavorite,
      provider: row.provider || '',
      model: row.model || '',
      online: !(row.is_online === false || row.is_online === 0),
    };
  }

  function findDeviceByKey(key) {
    return state.devices.find(d => d.key === key);
  }

  function syncRoomsFromDevices() {
    if (guestMode) return;
    const names = [];
    state.devices.forEach(d => {
      const room = d.room || 'Unassigned';
      if (names.indexOf(room) === -1) names.push(room);
    });
    names.sort((a, b) => {
      if (a === 'Unassigned') return 1;
      if (b === 'Unassigned') return -1;
      return a.localeCompare(b);
    });
    state.rooms = names.map(name => ({ name: name, icon: ROOM_ICONS[name] || 'sofa' }));
  }

  function replaceSmartDevices(rows) {
    const local = state.devices.filter(d => d.source !== 'smart');
    state.devices = local.concat((rows || []).map(mapSmartDevice));
    syncRoomsFromDevices();
    homeReady = true;
    homeLoadError = '';
  }

  function homeIsEmpty() {
    return !guestMode && homeReady && state.devices.length === 0;
  }

  function emptyHomeHtml() {
    if (homeLoadError) {
      return `
        <div class="home-empty">
          <h3>Couldn't load your home</h3>
          <p>${escapeHtml(homeLoadError)}</p>
        </div>`;
    }
    return `
      <div class="home-empty">
        <div class="home-empty-icon" aria-hidden="true">${icons.bulb}</div>
        <h3>Your home is empty</h3>
        <p>New accounts start with no devices. Connect Govee or LIFX in Settings, then sync your lights.</p>
        <button type="button" class="auth-submit-btn home-empty-action" data-go-settings>Go to Settings</button>
      </div>`;
  }

  function bindEmptyActions(container) {
    if (!container) return;
    container.querySelectorAll('[data-go-settings]').forEach(btn => {
      btn.addEventListener('click', () => {
        window.location.hash = '#settings';
      });
    });
  }

  async function loadHomeDevices() {
    if (guestMode) return;
    const gen = ++homeLoadGen;
    homeLoadError = '';
    const localRes = await apiRequest('/devices', { method: 'GET' });
    if (guestMode || gen !== homeLoadGen) return;
    if (localRes.status === 401) {
      await expireSession();
      return;
    }
    const smartRes = await apiRequest('/smart/devices', { method: 'GET' });
    if (guestMode || gen !== homeLoadGen) return;
    if (smartRes.status === 401) {
      await expireSession();
      return;
    }

    const localRows = localRes.ok && localRes.data && Array.isArray(localRes.data.devices)
      ? localRes.data.devices : [];
    const smartRows = smartRes.ok && smartRes.data && Array.isArray(smartRes.data.devices)
      ? smartRes.data.devices : [];

    if (!localRes.ok) {
      homeLoadError = localRes.status === 404
        ? "Your device list isn't available on the server yet."
        : (localRes.offline ? "Can't reach the TwiLight server." : (localRes.error || 'Could not load your devices.'));
    }

    state.devices = localRows.map(mapLocalDevice);
    if (smartRes.ok) {
      state.devices = state.devices.concat(smartRows.map(mapSmartDevice));
    } else if (smartRes.status === 404 && !smartListMissingNoted) {
      smartListMissingNoted = true;
      showToast("Synced Govee and LIFX devices aren't available on the server yet.", 'info');
    } else if (!smartRes.ok && smartRes.status !== 404 && !homeLoadError) {
      showToast(smartRes.error || 'Could not load synced devices.', 'error');
    }

    syncRoomsFromDevices();
    homeReady = true;
    refreshAllViews();
  }

  function localBodyFromPatch(patch) {
    const body = {};
    if ('on' in patch) body.is_on = !!patch.on;
    if ('brightness' in patch) body.brightness = patch.brightness;
    if ('colorTemp' in patch) body.color_temp = patch.colorTemp;
    if ('speed' in patch) body.speed = patch.speed;
    if ('temp' in patch) body.temp = patch.temp;
    if ('mode' in patch) body.mode = patch.mode;
    if ('locked' in patch) body.locked = !!patch.locked;
    if ('favorite' in patch) body.favorite = !!patch.favorite;
    return body;
  }

  function enqueueDeviceWrite(key, fn) {
    const prev = deviceWriteChain.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    deviceWriteChain.set(key, next);
    return next;
  }

  function applyDevicePatch(device, patch) {
    Object.assign(device, patch);
    if (patch.room !== undefined) {
      device.room = String(patch.room || '').trim() || 'Unassigned';
    }
  }

  function mergeServerDevice(device, row) {
    const mapped = device.source === 'smart' ? mapSmartDevice(row) : mapLocalDevice(row);
    if (device.source === 'smart' && !(row.room && String(row.room).trim())) mapped.room = device.room;
    if (device.source === 'smart' && !Object.prototype.hasOwnProperty.call(row, 'favorite')) {
      mapped.favorite = device.favorite;
      mapped.favoriteKnown = device.favoriteKnown;
    }
    Object.assign(device, mapped);
  }

  async function updateDevice(device, patch, opts) {
    const options = opts || {};
    const before = Object.assign({}, device);
    applyDevicePatch(device, patch);
    if (patch.room !== undefined) syncRoomsFromDevices();
    if (options.render !== false) refreshAllViews();
    if (guestMode) return;

    await enqueueDeviceWrite(device.key, async () => {
      let result;
      const meta = device.source === 'smart' && (patch.room !== undefined || patch.favorite !== undefined);
      if (meta) {
        const body = {};
        if (patch.room !== undefined) body.room = device.room === 'Unassigned' ? '' : device.room;
        if (patch.favorite !== undefined) body.favorite = !!device.favorite;
        result = await apiRequest('/smart/devices/' + encodeURIComponent(device.id), {
          method: 'PATCH',
          body: JSON.stringify(body),
        });
      } else if (device.source === 'smart') {
        let action = null;
        let value;
        if ('on' in patch) action = patch.on ? 'turn_on' : 'turn_off';
        else if ('brightness' in patch) {
          action = 'set_brightness';
          value = patch.brightness;
        } else if ('colorTemp' in patch) {
          action = 'set_color_temp';
          value = patch.colorTemp;
        }
        if (!action) return;
        const payload = { device_id: device.id, action: action };
        if (value !== undefined) payload.value = value;
        result = await apiRequest('/smart/control', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      } else {
        result = await apiRequest('/devices/' + encodeURIComponent(device.id), {
          method: 'PUT',
          body: JSON.stringify(localBodyFromPatch(patch)),
        });
      }

      if (guestMode) return;
      if (!result) return;
      if (result.status === 401) {
        await expireSession();
        return;
      }
      if (result.status === 404) {
        Object.assign(device, before);
        syncRoomsFromDevices();
        refreshAllViews();
        showToast(meta
          ? "Saving a room or favorite isn't available on the server yet."
          : "That device update isn't available on the server yet.", 'info');
        return;
      }
      if (!result.ok && meta && patch.favorite !== undefined && /favorite/i.test(result.error || '')) {
        smartFavoriteSupported = false;
        Object.assign(device, before);
        refreshAllViews();
        showToast('Favorites are not available for synced devices yet.', 'info');
        return;
      }
      if (!result.ok) {
        Object.assign(device, before);
        syncRoomsFromDevices();
        refreshAllViews();
        showToast(result.error || 'Could not update that device.', 'error');
        return;
      }
      if (result.data && result.data.device) {
        mergeServerDevice(device, result.data.device);
        syncRoomsFromDevices();
        if (options.render !== false) refreshAllViews();
      }
    });
  }

  function bindSyncButton() {
    const syncBtn = document.getElementById('syncSmartBtn');
    if (!syncBtn || syncBtn.dataset.bound === '1') return;
    syncBtn.dataset.bound = '1';
    syncBtn.addEventListener('click', async () => {
      syncBtn.classList.add('syncing');
      await syncSmartDevices();
      syncBtn.classList.remove('syncing');
    });
  }

  function initDeleteAccount() {
    const form = document.getElementById('deleteAccountForm');
    if (!form || form.dataset.bound === '1') return;
    form.dataset.bound = '1';
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (guestMode || !authToken) return;
      hideAuthError('deleteAccountError');
      const passwordInput = document.getElementById('deleteAccountPassword');
      const password = passwordInput ? passwordInput.value : '';
      if (!password) {
        showAuthError('deleteAccountError', 'Enter your password to delete the account.');
        return;
      }
      const confirmed = confirm('Delete your TwiLight account? This cannot be undone.');
      if (!confirmed) return;
      setButtonLoading('deleteAccountBtn', true);
      const result = await apiRequest('/auth/me', {
        method: 'DELETE',
        body: JSON.stringify({ password: password }),
      });
      setButtonLoading('deleteAccountBtn', false);
      if (guestMode) return;
      if (!result.ok) {
        showAuthError('deleteAccountError', routeMissingMessage(result, "Account deletion isn't available on the server yet."));
        return;
      }
      if (passwordInput) passwordInput.value = '';
      clearStoredSession();
      authToken = null;
      currentUser = null;
      guestMode = false;
      setSessionChrome();
      showAuthScreen();
      showToast('Account deleted', 'success');
    });
  }

  function formatWhen(value) {
    if (!value) return '';
    const raw = String(value);
    const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) || raw.indexOf('T') !== -1 ? raw : raw.replace(' ', 'T') + 'Z';
    const date = new Date(normalized);
    if (Number.isNaN(date.getTime())) return raw;
    return date.toLocaleString();
  }

  function listFrom(data, key) {
    if (!data) return [];
    if (Array.isArray(data[key])) return data[key];
    return [];
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('Invite link copied', 'success');
    } catch (_) {
      showToast('Select the link and copy it', 'info');
    }
  }

  function renderInviteResult(invite) {
    const box = document.getElementById('adminInviteResult');
    if (!box || !invite || !invite.code) return;
    const link = inviteLink(invite.code);
    box.hidden = false;
    box.innerHTML = `
      <div class="admin-code">${escapeHtml(invite.code)}</div>
      <p class="admin-meta">${invite.expires_at ? 'Expires ' + escapeHtml(formatWhen(invite.expires_at)) : 'No expiry'}</p>
      <div class="admin-link-row">
        <input class="setting-input admin-link-input" readonly value="${escapeHtml(link)}" aria-label="Invite link">
        <button type="button" class="btn-admin-primary" data-copy-invite>Copy link</button>
      </div>`;
    const copyBtn = box.querySelector('[data-copy-invite]');
    const input = box.querySelector('input');
    if (copyBtn) copyBtn.addEventListener('click', () => copyText(link));
    if (input) input.addEventListener('focus', () => input.select());
  }

  function renderInviteList(invites, note) {
    const el = document.getElementById('adminInvites');
    if (!el) return;
    if (note) {
      el.innerHTML = '<p class="home-inline-note">' + escapeHtml(note) + '</p>';
      return;
    }
    if (!invites.length) {
      el.innerHTML = '<p class="home-inline-note">No invites yet.</p>';
      return;
    }
    el.innerHTML = invites.map(inv => {
      const code = inv.code || inv.invite_code || '';
      const used = inv.used || inv.used_at || inv.redeemed_at || inv.used_by;
      const revoked = inv.revoked || inv.revoked_at;
      const status = revoked ? 'Revoked' : used ? 'Used' : 'Open';
      const expiry = inv.expires_at ? ' · Expires ' + escapeHtml(formatWhen(inv.expires_at)) : '';
      const action = revoked || used ? '' : `<button type="button" class="btn-danger-quiet" data-revoke-invite="${escapeHtml(code)}">Revoke</button>`;
      return `
        <div class="admin-row">
          <div>
            <div class="admin-row-title">${escapeHtml(code)}</div>
            <div class="admin-meta">${escapeHtml(status)}${expiry}</div>
          </div>
          ${action}
        </div>`;
    }).join('');
    el.querySelectorAll('[data-revoke-invite]').forEach(btn => {
      btn.addEventListener('click', () => revokeInvite(btn.getAttribute('data-revoke-invite')));
    });
  }

  function renderUserList(users, note) {
    const el = document.getElementById('adminUsers');
    if (!el) return;
    if (note) {
      el.innerHTML = '<p class="home-inline-note">' + escapeHtml(note) + '</p>';
      return;
    }
    if (!users.length) {
      el.innerHTML = '<p class="home-inline-note">No accounts yet.</p>';
      return;
    }
    el.innerHTML = users.map(user => {
      const id = user.id;
      const name = user.display_name || 'User';
      const email = user.email || '';
      const you = currentUser && String(currentUser.id) === String(id);
      return `
        <div class="admin-row">
          <div>
            <div class="admin-row-title">${escapeHtml(name)}${user.is_admin ? ' · Admin' : ''}${you ? ' · You' : ''}</div>
            <div class="admin-meta">${escapeHtml(email)}</div>
          </div>
          <button type="button" class="btn-danger-quiet" data-delete-user="${escapeHtml(id)}" data-delete-email="${escapeHtml(email)}">Delete</button>
        </div>`;
    }).join('');
    el.querySelectorAll('[data-delete-user]').forEach(btn => {
      btn.addEventListener('click', () => deleteAdminUser(btn.getAttribute('data-delete-user'), btn.getAttribute('data-delete-email')));
    });
  }

  async function loadAdminLists() {
    if (guestMode || !currentUser || currentUser.is_admin !== true) return;
    const invitesEl = document.getElementById('adminInvites');
    const usersEl = document.getElementById('adminUsers');
    if (invitesEl) invitesEl.innerHTML = '<p class="home-inline-note">Loading invites…</p>';
    if (usersEl) usersEl.innerHTML = '<p class="home-inline-note">Loading people…</p>';

    const invitesRes = await apiRequest('/admin/invites', { method: 'GET' });
    if (guestMode) return;
    if (invitesRes.status === 401) {
      await expireSession();
      return;
    }
    if (!invitesRes.ok) {
      renderInviteList([], routeMissingMessage(invitesRes, "Invite list isn't available on the server yet."));
    } else {
      renderInviteList(listFrom(invitesRes.data, 'invites'));
    }

    const usersRes = await apiRequest('/admin/users', { method: 'GET' });
    if (guestMode) return;
    if (usersRes.status === 401) {
      await expireSession();
      return;
    }
    if (!usersRes.ok) {
      renderUserList([], routeMissingMessage(usersRes, "The people list isn't available on the server yet."));
    } else {
      renderUserList(listFrom(usersRes.data, 'users'));
    }
  }

  async function createInvite(event) {
    event.preventDefault();
    if (guestMode || !currentUser || currentUser.is_admin !== true) return;
    hideAuthError('adminInviteError');
    const expiresInput = document.getElementById('inviteExpires');
    const raw = expiresInput ? expiresInput.value.trim() : '';
    const body = {};
    if (raw) {
      const days = Number(raw);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        showAuthError('adminInviteError', 'Enter a whole number of days from 1 to 365, or leave it blank.');
        return;
      }
      body.expires_in_days = days;
    }
    setButtonLoading('createInviteBtn', true);
    const result = await apiRequest('/admin/invites', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    setButtonLoading('createInviteBtn', false);
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      showAuthError('adminInviteError', routeMissingMessage(result, "Creating invites isn't available on the server yet."));
      return;
    }
    const invite = result.data && result.data.code ? result.data : (result.data && result.data.invite);
    if (!invite || !invite.code) {
      showAuthError('adminInviteError', 'The server did not return an invite code.');
      return;
    }
    renderInviteResult(invite);
    showToast('Invite created', 'success');
    loadAdminLists();
  }

  async function revokeInvite(code) {
    if (!code || guestMode) return;
    const result = await apiRequest('/admin/invites/' + encodeURIComponent(code), { method: 'DELETE' });
    if (!result.ok) {
      showToast(routeMissingMessage(result, "Revoking invites isn't available on the server yet."), result.status === 404 ? 'info' : 'error');
      return;
    }
    showToast('Invite revoked', 'success');
    loadAdminLists();
  }

  async function deleteAdminUser(id, email) {
    if (id == null || id === '' || guestMode) return;
    const label = email || 'this person';
    if (!confirm('Delete ' + label + '? They will lose access.')) return;
    const result = await apiRequest('/admin/users/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!result.ok) {
      showToast(routeMissingMessage(result, "Deleting people isn't available on the server yet."), result.status === 404 ? 'info' : 'error');
      return;
    }
    showToast('Account removed', 'success');
    if (currentUser && String(currentUser.id) === String(id)) {
      clearStoredSession();
      authToken = null;
      currentUser = null;
      guestMode = false;
      setSessionChrome();
      showAuthScreen();
      return;
    }
    loadAdminLists();
  }

  function initAdmin() {
    const form = document.getElementById('adminInviteForm');
    if (form && form.dataset.bound !== '1') {
      form.dataset.bound = '1';
      form.addEventListener('submit', createInvite);
    }
    const refresh = document.getElementById('refreshAdminBtn');
    if (refresh && refresh.dataset.bound !== '1') {
      refresh.dataset.bound = '1';
      refresh.addEventListener('click', loadAdminLists);
    }
  }

  function initDashboard() {
    initTheme();
    if (guestMode) {
      showSkeleton();
      setTimeout(() => {
        handleHash();
      }, 200);
      return;
    }
    showSkeleton();
    handleHash();
    loadHomeDevices();
  }

  // =============================================
  // INIT
  // =============================================
  async function init() {
    ensureSampleSnapshot();
    initTheme();
    initAuthUI();
    initDeleteAccount();
    initAdmin();
    bindSyncButton();
    applyInviteFromUrl();

    // Deep link: sample home only. Do not call /auth/me or anything else.
    if (wantsGuestDemo()) {
      enterGuestMode();
      return;
    }

    // No public API on this host: stay on the auth screen and do not fetch.
    if (!API_BASE) {
      showAuthGuidance(AUTH_NOTE_UNCONFIGURED);
      showAuthScreen();
      return;
    }

    const stored = readStoredSession();
    if (!stored) {
      showAuthScreen();
      return;
    }

    authToken = stored.token;
    const result = await checkSession();
    // A visitor may have opened the demo while the session check was in flight.
    if (guestMode) return;
    if (result.ok && result.data && result.data.user) {
      currentUser = result.data.user;
      writeStoredSession(authToken, currentUser);
      onAuthSuccess();
      return;
    }
    if (result.offline) {
      showAuthGuidance(AUTH_NOTE_UNREACHABLE);
      showAuthScreen();
      return;
    }
    clearStoredSession();
    authToken = null;
    currentUser = null;
    showAuthScreen();
  }

  // Wait for DOM
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
