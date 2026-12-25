/* app.js — TwiLight Smart Home */

(function () {
  'use strict';

  // =============================================
  // AUTH STATE
  // =============================================
  // Public API root for the static site (GitHub Pages and any non-local host).
  // No trailing slash. Leave this empty to disable remote calls.
  // Local pages (localhost, 127.0.0.1, ::1) always use the local twilight-api.
  const PRODUCTION_API_BASE = 'https://api.twilighthome.app/api';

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
  let openDetailKey = null;
  const deviceWriteChain = new Map();
  const brightnessTimers = new Map();
  const colorTempTimers = new Map();
  const sceneCache = new Map();
  const segmentSelection = new Map();
  const chosenScene = new Map();
  const CONTROL_DEBOUNCE_MS = 300;

  // Tab session only. A refresh keeps the sign-in; closing the tab drops it.
  const SESSION_STORAGE_KEY = 'twilight.session';
  const PAGES_APP_URL = 'https://twilighthome.app/';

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
    'Govee, LIFX, and Home Assistant need a real account and the TwiLight API. This demo keeps changes in your browser.';
  const FORGOT_SUCCESS_MESSAGE =
    'If an account exists for that email, a password reset link has been sent.';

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
    const body = {
      email: email,
      password: password,
      display_name: displayName,
    };
    // The API decides. The bootstrap admin can register once with no code.
    if (inviteCode) body.invite_code = inviteCode;
    return apiRequest('/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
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
    const displayName = currentUser.display_name || 'User';
    if (nameEl) nameEl.textContent = displayName;
    if (emailEl) emailEl.textContent = currentUser.email || '';
    if (avatarEl) avatarEl.textContent = displayName.charAt(0).toUpperCase();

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
    ['energySampleNote', 'energyKpiTag'].forEach(id => {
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

  function showAuthMessage(containerId, message, kind) {
    const el = document.getElementById(containerId);
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.classList.remove('visible');
      return;
    }
    el.textContent = message;
    el.classList.add('visible');
    if (kind === 'error') el.classList.add('visible');
  }

  function showAuthTab(name) {
    document.querySelectorAll('.auth-tab').forEach(tab => {
      tab.classList.toggle('active', tab.dataset.tab === name);
    });
    const tabs = document.querySelector('.auth-tabs');
    if (tabs) tabs.hidden = name === 'forgot' || name === 'reset';
    const panels = {
      login: 'loginForm',
      register: 'registerForm',
      forgot: 'forgotForm',
      reset: 'resetForm',
    };
    Object.keys(panels).forEach(key => {
      const el = document.getElementById(panels[key]);
      if (el) el.style.display = key === name ? '' : 'none';
    });
    hideAuthError('loginError');
    hideAuthError('registerError');
    hideAuthError('forgotError');
    hideAuthError('resetError');
    if (name !== 'login') showAuthMessage('loginSuccess', '');
  }

  function applyInviteFromUrl() {
    const code = inviteCodeFromUrl();
    const input = document.getElementById('regInvite');
    if (input && code) input.value = code;
    if (code && !hasResetLink()) showAuthTab('register');
  }

  function hasResetLink() {
    return new URLSearchParams(location.search).has('reset');
  }

  function resetTokenFromUrl() {
    return (new URLSearchParams(location.search).get('reset') || '').trim();
  }

  function clearResetParam() {
    const url = new URL(location.href);
    if (!url.searchParams.has('reset')) return;
    url.searchParams.delete('reset');
    const next = url.pathname + url.search + url.hash;
    history.replaceState(null, '', next);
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
    showAuthMessage('loginSuccess', '');
    updatePasswordStrength('');
    showAuthTab('login');
    applyInviteFromUrl();
    if (hasResetLink()) showAuthTab('reset');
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
        showAuthMessage('loginSuccess', '');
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

    const forgotLink = document.getElementById('forgotPasswordLink');
    if (forgotLink) {
      forgotLink.addEventListener('click', () => {
        const loginEmail = document.getElementById('loginEmail');
        const forgotEmail = document.getElementById('forgotEmail');
        if (forgotEmail && loginEmail && loginEmail.value && !forgotEmail.value) {
          forgotEmail.value = loginEmail.value;
        }
        showAuthMessage('forgotSuccess', '');
        showAuthTab('forgot');
      });
    }
    const forgotBack = document.getElementById('forgotBackBtn');
    if (forgotBack) forgotBack.addEventListener('click', () => showAuthTab('login'));
    const resetBack = document.getElementById('resetBackBtn');
    if (resetBack) resetBack.addEventListener('click', () => showAuthTab('login'));

    const forgotForm = document.getElementById('forgotForm');
    if (forgotForm) {
      forgotForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideAuthError('forgotError');
        showAuthMessage('forgotSuccess', '');
        const email = document.getElementById('forgotEmail').value.trim();
        if (!email) {
          showAuthError('forgotError', 'Email is required.');
          return;
        }
        setButtonLoading('forgotBtn', true);
        const result = await apiRequest('/auth/forgot', {
          method: 'POST',
          body: JSON.stringify({ email: email }),
        });
        setButtonLoading('forgotBtn', false);
        if (guestMode) return;
        if (result.ok) {
          showAuthMessage('forgotSuccess', FORGOT_SUCCESS_MESSAGE);
          return;
        }
        if (result.status === 400 || result.status === 429) {
          showAuthError('forgotError', result.error || 'Request failed');
          return;
        }
        showAuthError('forgotError', result.error || 'Request failed');
      });
    }

    const resetForm = document.getElementById('resetForm');
    if (resetForm) {
      resetForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideAuthError('resetError');
        showAuthMessage('resetSuccess', '');
        const password = document.getElementById('resetPassword').value;
        const confirm = document.getElementById('resetPasswordConfirm').value;
        if (password.length < 8) {
          showAuthError('resetError', 'Password must be at least 8 characters');
          return;
        }
        if (password !== confirm) {
          showAuthError('resetError', 'Passwords do not match.');
          return;
        }
        const token = resetTokenFromUrl();
        setButtonLoading('resetBtn', true);
        const result = await apiRequest('/auth/reset', {
          method: 'POST',
          body: JSON.stringify({ token: token, password: password }),
        });
        setButtonLoading('resetBtn', false);
        if (guestMode) return;
        if (!result.ok) {
          if (result.status === 400 || result.status === 429) {
            showAuthError('resetError', result.error || 'Request failed');
          } else {
            showAuthError('resetError', result.error || 'Request failed');
          }
          return;
        }
        clearStoredSession();
        authToken = null;
        currentUser = null;
        clearResetParam();
        resetForm.reset();
        showAuthTab('login');
        showAuthMessage('loginSuccess', 'Password updated. Sign in with your new password.');
      });
    }
  }

  function onAuthSuccess() {
    if (guestMode) {
      restoreSampleHome();
    } else {
      homeReady = false;
      homeLoadError = '';
      state.devices = [];
      state.rooms = [];
      state.scenes = [];
      state.automations = [];
      automationsLoaded = false;
      scenesLoaded = false;
      scenesLoadError = '';
      homeLocation = null;
      automationDraft = null;
      sceneDraft = null;
      pendingConfirm = null;
      sceneActivateStatus = {};
      state.activeRoomFilter = 'all';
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
    activeRoomFilter: 'all',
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
      {
        id: 21,
        name: 'Thermo-Hygrometer',
        vendorName: 'Thermo-Hygrometer',
        room: 'Living Room',
        type: 'sensor',
        provider: 'govee',
        model: 'H5179',
        goveeType: 'devices.types.thermometer',
        on: false,
        online: true,
        favorite: true,
        brightness: null,
        temperature: 72.4,
        humidity: 41,
        capabilities: {
          power: false,
          brightness: null,
          color: false,
          color_temp: null,
          scenes: false,
          diy_scenes: false,
          segments: null,
          sensor: { temperature: true, humidity: true },
        },
      },
      {
        id: 22,
        name: 'H6072 Floor Lamp',
        vendorName: 'Floor Lamp Basic',
        room: 'Living Room',
        type: 'light',
        provider: 'govee',
        model: 'H6072',
        goveeType: 'devices.types.light',
        on: true,
        online: true,
        favorite: true,
        brightness: 37,
        colorTemp: 2700,
        color: { r: 255, g: 80, b: 40, hex: '#ff5028' },
        capabilities: {
          power: true,
          brightness: { min: 1, max: 100 },
          color: true,
          color_temp: { min: 2000, max: 9000 },
          scenes: true,
          diy_scenes: true,
          segments: null,
          sensor: null,
        },
        demoScenes: [
          { name: 'Sunrise', value: { paramId: 4280, id: 3853 } },
          { name: 'Ocean', value: { paramId: 4287, id: 3860 } },
        ],
        demoDiyScenes: [
          { name: 'Xmas', value: 8216930 },
          { name: 'Test', value: 8216643 },
        ],
      },
      {
        id: 23,
        name: 'Light Bar',
        vendorName: 'Glide Hexa',
        room: 'Office',
        type: 'light',
        provider: 'govee',
        model: 'H6061',
        goveeType: 'devices.types.light',
        on: true,
        online: true,
        favorite: false,
        brightness: 60,
        color: { r: 0, g: 0, b: 255, hex: '#0000ff' },
        capabilities: {
          power: true,
          brightness: { min: 1, max: 100 },
          color: true,
          color_temp: null,
          scenes: false,
          diy_scenes: false,
          segments: {
            color: true,
            brightness: { min: 0, max: 100 },
            index: { min: 0, max: 14 },
            count: { min: 1, max: 15 },
          },
          sensor: null,
        },
      },
      {
        id: 24,
        name: 'Porch Light',
        vendorName: 'Porch Light',
        room: 'Hallway',
        type: 'light',
        provider: 'govee',
        model: 'H6008',
        goveeType: 'devices.types.light',
        on: false,
        online: false,
        favorite: false,
        brightness: 20,
        colorTemp: 2700,
        capabilities: {
          power: true,
          brightness: { min: 1, max: 100 },
          color: false,
          color_temp: { min: 2700, max: 6500 },
          scenes: false,
          diy_scenes: false,
          segments: null,
          sensor: null,
        },
      },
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
    automations: [],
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
    const map = {
      light: 'bulb',
      fan: 'fan',
      thermostat: 'thermo',
      climate: 'thermo',
      sensor: 'thermo',
      plug: 'plug',
      switch: 'plug',
      lock: 'lock',
      speaker: 'speaker',
      media_player: 'speaker',
      cover: 'door',
    };
    return icons[map[type] || 'plug'] || icons.plug;
  }

  function providerLabel(id) {
    if (id === 'homeassistant') return 'Home Assistant';
    if (!id) return '';
    return id.charAt(0).toUpperCase() + id.slice(1);
  }

  function deviceRoomMeta(d) {
    const room = d.room || 'Unassigned';
    if (!d.provider) return room;
    return room + ' · ' + providerLabel(d.provider);
  }

  function getRoomIcon(iconName) {
    return icons[iconName] || icons.sofa;
  }

  function flagsFromRow(row) {
    const caps = row && row.capabilities;
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return null;
    if ('power' in caps && 'sensor' in caps && 'scenes' in caps) return caps;
    return null;
  }

  function capabilityFlags(device) {
    return flagsFromRow(device);
  }

  function isSensorDevice(device) {
    if (!device) return false;
    if (device.type === 'sensor') return true;
    const flags = capabilityFlags(device);
    return !!(flags && flags.sensor && flags.power === false && !flags.brightness);
  }

  function showsPower(device) {
    if (!device || isSensorDevice(device)) return false;
    const flags = capabilityFlags(device);
    if (flags) return flags.power !== false;
    return true;
  }

  function normalizeRange(range, fallbackMin, fallbackMax) {
    const min = range && Number(range.min);
    const max = range && Number(range.max);
    const low = Number.isFinite(min) ? min : fallbackMin;
    const high = Number.isFinite(max) ? max : fallbackMax;
    return { min: Math.min(low, high), max: Math.max(low, high) };
  }

  function clampInt(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, Math.round(n)));
  }

  function brightnessRange(device) {
    if (!device || isSensorDevice(device)) return null;
    const flags = capabilityFlags(device);
    if (flags) {
      if (!flags.brightness) return null;
      return normalizeRange(flags.brightness, 1, 100);
    }
    if (device.provider === 'govee') return { min: 1, max: 100 };
    if (device.provider === 'lifx') return { min: 0, max: 100 };
    if (device.provider === 'homeassistant') {
      const actions = haActions(device);
      if (device.type === 'light' || (device.type === 'fan' && actions.indexOf('set_brightness') !== -1)) {
        return { min: 0, max: 100 };
      }
      return null;
    }
    if (device.source !== 'smart' && device.type === 'light') return { min: 0, max: 100 };
    if (device.source === 'smart') return { min: 0, max: 100 };
    return null;
  }

  function colorTempRange(device) {
    if (!device || isSensorDevice(device)) return null;
    const flags = capabilityFlags(device);
    if (flags) {
      if (!flags.color_temp) return null;
      return normalizeRange(flags.color_temp, 2000, 9000);
    }
    if (device.provider === 'homeassistant') {
      if (haActions(device).indexOf('set_color_temp') === -1) return null;
      const caps = haDoc(device);
      return {
        min: Number(caps.min_color_temp_kelvin) || 2000,
        max: Number(caps.max_color_temp_kelvin) || 6500,
      };
    }
    if (device.provider === 'lifx') return { min: 1500, max: 9000 };
    return null;
  }

  function showsColorControl(device) {
    if (!device || device.provider === 'lifx' || isSensorDevice(device)) return false;
    const flags = capabilityFlags(device);
    if (flags && flags.color) {
      return device.provider === 'govee' || device.provider === 'homeassistant' || device.source !== 'smart';
    }
    if (device.provider === 'homeassistant') return haActions(device).indexOf('set_color') !== -1;
    return false;
  }

  function haDoc(device) {
    if (device && device.haCapabilities && typeof device.haCapabilities === 'object' && !Array.isArray(device.haCapabilities)) {
      return device.haCapabilities;
    }
    const caps = device && device.capabilities;
    if (caps && !Array.isArray(caps) && Array.isArray(caps.actions)) return caps;
    return caps && !Array.isArray(caps) ? caps : {};
  }

  function rgbToHex(r, g, b) {
    return '#' + [r, g, b].map(n => {
      const v = Math.max(0, Math.min(255, Number(n) || 0));
      return v.toString(16).padStart(2, '0');
    }).join('');
  }

  function deviceColorHex(device) {
    const color = device && device.color;
    if (color && typeof color.hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(color.hex)) return color.hex.toLowerCase();
    if (color && color.r != null) return rgbToHex(color.r, color.g, color.b);
    const caps = haDoc(device);
    if (Array.isArray(caps.rgb_color)) return rgbToHex(caps.rgb_color[0], caps.rgb_color[1], caps.rgb_color[2]);
    return '#ffd6aa';
  }

  function formatFahrenheit(value) {
    if (value == null || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const rounded = Math.round(n * 10) / 10;
    return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + '°F';
  }

  function formatHumidity(value) {
    if (value == null || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const rounded = Math.round(n * 10) / 10;
    return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + '%';
  }

  function sensorVisibility(device) {
    const flags = capabilityFlags(device);
    const sensor = flags && flags.sensor && typeof flags.sensor === 'object' ? flags.sensor : null;
    if (sensor) return { temperature: !!sensor.temperature, humidity: !!sensor.humidity };
    if (device && device.type === 'sensor') return { temperature: true, humidity: true };
    return { temperature: false, humidity: false };
  }

  function sensorStatusText(device) {
    const vis = sensorVisibility(device);
    const parts = [];
    if (vis.temperature) parts.push(formatFahrenheit(device.temperature));
    if (vis.humidity) parts.push(formatHumidity(device.humidity));
    return parts.length ? parts.join(' · ') : 'Sensor';
  }

  function renderSensorReadout(device) {
    const vis = sensorVisibility(device);
    const bits = [];
    if (vis.temperature) {
      bits.push(`<div class="sensor-reading"><span>Temperature</span><strong>${escapeHtml(formatFahrenheit(device.temperature))}</strong></div>`);
    }
    if (vis.humidity) {
      bits.push(`<div class="sensor-reading"><span>Humidity</span><strong>${escapeHtml(formatHumidity(device.humidity))}</strong></div>`);
    }
    if (!bits.length) return '';
    return `<div class="sensor-readout">${bits.join('')}</div>`;
  }

  function renderBrightnessSlider(device, key, name, label) {
    const range = brightnessRange(device);
    if (!range) return '';
    const current = device.brightness == null ? range.min : clampInt(device.brightness, range.min, range.max);
    const text = label || 'Brightness';
    return `
      <div class="slider-control">
        <label>${escapeHtml(text)}</label>
        <input type="range" min="${range.min}" max="${range.max}" step="1" value="${current}" data-device-key="${key}" data-prop="brightness" aria-label="${escapeHtml(text)} for ${name}" aria-valuemin="${range.min}" aria-valuemax="${range.max}" aria-valuenow="${current}">
        <span class="slider-value">${current}%</span>
      </div>`;
  }

  function colorSwatch(device) {
    if (!showsColorControl(device) || !device.color) return '';
    const hex = deviceColorHex(device);
    if (!/^#[0-9a-f]{6}$/.test(hex)) return '';
    return `<span class="color-swatch" style="background:${hex}" title="Color ${escapeHtml(hex)}"></span>`;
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

  function bindChromeControls() {
    const skip = document.getElementById('skipToContent');
    if (skip) {
      skip.addEventListener('focus', () => skip.classList.remove('sr-only'));
      skip.addEventListener('blur', () => skip.classList.add('sr-only'));
    }
    const overlay = document.getElementById('sidebarOverlay');
    if (overlay) overlay.addEventListener('click', closeSidebar);
    const hamburger = document.getElementById('hamburgerBtn');
    if (hamburger) hamburger.addEventListener('click', toggleSidebar);
    const themeToggle = document.getElementById('themeToggle');
    if (themeToggle) themeToggle.addEventListener('click', toggleTheme);
  }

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
      case 'scenes':
        if (!guestMode && !scenesLoaded) loadScenes();
        else renderScenesView();
        break;
      case 'automations':
        if (!guestMode && !automationsLoaded) loadAutomations();
        else renderAutomationsView();
        break;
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
  }

  function renderSparkline() {
    const canvas = document.getElementById('sparklineEnergy');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const series = (state.energyData && state.energyData.daily && state.energyData.daily.data) || [];
    const cssWidth = Math.max(1, Math.round(canvas.clientWidth || (canvas.parentElement && canvas.parentElement.clientWidth) || 160));
    const cssHeight = Math.max(1, Math.round(canvas.clientHeight || 28));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    if (series.length < 2) return;

    const accentColor = getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() || '#d4a050';
    const min = Math.min.apply(null, series);
    const max = Math.max.apply(null, series);
    const range = max - min || 1;
    const padY = 2;
    const points = series.map((value, index) => {
      const x = (index / (series.length - 1)) * cssWidth;
      const y = cssHeight - padY - ((value - min) / range) * (cssHeight - padY * 2);
      return [x, y];
    });

    ctx.beginPath();
    ctx.moveTo(points[0][0], cssHeight);
    points.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(points[points.length - 1][0], cssHeight);
    ctx.closePath();
    ctx.fillStyle = accentColor;
    ctx.globalAlpha = 0.13;
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.beginPath();
    points.forEach(([x, y], index) => {
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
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
      if (header) header.hidden = false;
      if (roomsBlock) roomsBlock.hidden = false;
      container.innerHTML = skeletonDeviceCards(4);
      container.setAttribute('aria-busy', 'true');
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
    container.removeAttribute('aria-busy');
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
    const power = showsPower(d);
    const sensor = isSensorDevice(d);
    const offline = d.online === false;
    const onClass = !offline && power && d.on ? ' on' : '';
    const offlineClass = offline ? ' offline' : '';
    const key = escapeHtml(d.key);
    const name = escapeHtml(d.name);
    let controls = '';

    if (sensor) {
      const readout = renderSensorReadout(d);
      controls = readout ? `<div class="device-controls">${readout}</div>` : '';
    } else if (d.provider === 'homeassistant') {
      controls = renderHaControls(d, key, name);
    } else if (capabilityFlags(d) || d.provider === 'govee' || d.provider === 'lifx') {
      const slider = renderBrightnessSlider(d, key, name);
      const swatch = colorSwatch(d);
      if (slider || swatch) controls = `<div class="device-controls">${swatch}${slider}</div>`;
    } else if (d.source !== 'smart' && d.type === 'fan') {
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
      const slider = renderBrightnessSlider(d, key, name);
      controls = slider ? `<div class="device-controls">${slider}</div>` : '';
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

    const toggle = power
      ? `<div class="toggle-switch${d.on ? ' on' : ''}" data-device-key="${key}" role="switch" aria-checked="${d.on ? 'true' : 'false'}" aria-label="Toggle ${name}" tabindex="0"></div>`
      : '';
    const offlineBadge = offline ? '<span class="offline-badge">Offline</span>' : '';
    const rename = (d.source === 'smart' || guestMode)
      ? `<button type="button" class="device-rename-btn" data-rename-key="${key}" aria-label="Rename ${name}">Rename</button>`
      : '';
    const vendorLine = d.vendorName && d.vendorName !== d.name
      ? `<div class="device-vendor">Original: ${escapeHtml(d.vendorName)}</div>`
      : '';
    const error = d.controlError
      ? `<p class="device-inline-error" role="alert">${escapeHtml(d.controlError)}</p>`
      : '';

    return `
      <div class="device-card${onClass}${offlineClass}" data-device-key="${key}" data-device-type="${escapeHtml(d.type || '')}" tabindex="0">
        <div class="device-card-header">
          <div class="device-icon">${getDeviceIcon(d.type)}</div>
          <div class="device-card-badges">${offlineBadge}${toggle}</div>
        </div>
        <div class="device-name-row">
          <div class="device-name">${name}</div>
          ${rename}
        </div>
        ${vendorLine}
        <div class="device-room">${escapeHtml(deviceRoomMeta(d))}</div>
        <div class="device-status">${escapeHtml(getStatusText(d))}</div>
        ${controls}
        ${assign}
        ${error}
      </div>`;
  }

  function haActions(d) {
    const doc = haDoc(d);
    const listed = doc && Array.isArray(doc.actions) ? doc.actions : null;
    if (listed && listed.length) return listed;
    const fallback = {
      light: ['turn_on', 'turn_off', 'toggle', 'set_brightness', 'set_color', 'set_color_temp'],
      switch: ['turn_on', 'turn_off', 'toggle'],
      fan: ['turn_on', 'turn_off', 'toggle', 'set_brightness'],
      climate: ['turn_on', 'turn_off', 'set_temperature', 'set_hvac_mode'],
      lock: ['lock', 'unlock', 'turn_on', 'turn_off'],
      cover: ['open', 'close', 'stop', 'turn_on', 'turn_off', 'set_position'],
      media_player: ['turn_on', 'turn_off', 'toggle', 'play', 'pause', 'set_volume'],
    };
    return fallback[d.type] || ['turn_on', 'turn_off'];
  }

  function renderHaControls(d, key, name) {
    const actions = haActions(d);
    const caps = haDoc(d);
    let html = '';

    if (d.type === 'light' || (d.type === 'fan' && actions.indexOf('set_brightness') !== -1)) {
      html += renderBrightnessSlider(d, key, name, d.type === 'fan' ? 'Speed' : 'Brightness');
    }

    if (d.type === 'light' && actions.indexOf('set_color_temp') !== -1) {
      const minK = Number(caps.min_color_temp_kelvin) || 2000;
      const maxK = Number(caps.max_color_temp_kelvin) || 6500;
      const current = Number(d.colorTemp) > 0 ? Number(d.colorTemp) : Math.round((minK + maxK) / 2);
      html += `
        <div class="slider-control">
          <label>Color temperature</label>
          <input type="range" min="${minK}" max="${maxK}" value="${current}" data-device-key="${key}" data-prop="colorTemp" aria-label="Color temperature for ${name}">
          <span class="slider-value">${current}K</span>
        </div>`;
    }

    if (d.type === 'light' && actions.indexOf('set_color') !== -1) {
      const rgb = Array.isArray(caps.rgb_color) ? caps.rgb_color : [255, 214, 170];
      const hex = '#' + rgb.map(n => {
        const v = Math.max(0, Math.min(255, Number(n) || 0));
        return v.toString(16).padStart(2, '0');
      }).join('');
      html += `
        <div class="slider-control">
          <label for="color-${key}">Color</label>
          <input type="color" id="color-${key}" value="${hex}" data-device-key="${key}" data-prop="color" aria-label="Color for ${name}">
        </div>`;
    }

    if (d.type === 'climate') {
      const temp = caps.temperature == null ? 72 : caps.temperature;
      const modes = Array.isArray(caps.hvac_modes) ? caps.hvac_modes : [];
      const currentMode = caps.hvac_mode || caps.state || '';
      html += `
        <div class="thermostat-control">
          <button class="temp-btn" data-device-key="${key}" data-ha-action="set_temperature" data-temp-dir="down" aria-label="Decrease temperature">−</button>
          <div class="temp-display">${escapeHtml(temp)}°</div>
          <button class="temp-btn" data-device-key="${key}" data-ha-action="set_temperature" data-temp-dir="up" aria-label="Increase temperature">+</button>
        </div>
        <div class="mode-selector">
          ${modes.map(m => `<button type="button" class="mode-btn${m === currentMode ? ' active' : ''}" data-device-key="${key}" data-ha-action="set_hvac_mode" data-hvac="${escapeHtml(m)}">${escapeHtml(m)}</button>`).join('')}
        </div>`;
    }

    if (d.type === 'lock') {
      const locked = !!d.on;
      html += `
        <div class="lock-status ${locked ? 'locked' : 'unlocked'}" data-device-key="${key}">
          ${locked ? icons.lock : icons.unlock}
          <span>${locked ? 'Locked' : 'Unlocked'}</span>
        </div>`;
    }

    if (d.type === 'cover') {
      const position = caps.current_position == null ? (d.on ? 100 : 0) : Number(caps.current_position);
      html += `
        <div class="smart-control-row">
          <button type="button" class="smart-control-btn" data-device-key="${key}" data-ha-action="open">Open</button>
          <button type="button" class="smart-control-btn" data-device-key="${key}" data-ha-action="stop">Stop</button>
          <button type="button" class="smart-control-btn" data-device-key="${key}" data-ha-action="close">Close</button>
        </div>
        <div class="slider-control">
          <label>Position</label>
          <input type="range" min="0" max="100" value="${position}" data-device-key="${key}" data-prop="position" aria-label="Position for ${name}">
          <span class="slider-value">${position}%</span>
        </div>`;
    }

    if (d.type === 'media_player') {
      const volume = Math.round((Number(caps.volume_level) || 0) * 100);
      html += `
        <div class="smart-control-row">
          <button type="button" class="smart-control-btn" data-device-key="${key}" data-ha-action="play">Play</button>
          <button type="button" class="smart-control-btn" data-device-key="${key}" data-ha-action="pause">Pause</button>
        </div>
        <div class="slider-control">
          <label>Volume</label>
          <input type="range" min="0" max="100" value="${volume}" data-device-key="${key}" data-prop="volume" aria-label="Volume for ${name}">
          <span class="slider-value">${volume}%</span>
        </div>`;
    }

    if (!html) return '';
    return `<div class="device-controls">${html}</div>`;
  }

  function getStatusText(d) {
    if (d.online === false) return 'Offline';
    if (isSensorDevice(d)) return sensorStatusText(d);
    if (d.provider === 'homeassistant') {
      const caps = d.capabilities || {};
      if (d.type === 'lock') return d.on ? 'Locked' : 'Unlocked';
      if (d.type === 'cover') {
        if (!d.on) return 'Closed';
        return caps.current_position == null ? 'Open' : 'Open · ' + caps.current_position + '%';
      }
      if (d.type === 'climate') {
        const mode = caps.hvac_mode || caps.state || '';
        return (caps.temperature == null ? '' : caps.temperature + '° · ') + mode;
      }
      if (d.type === 'media_player') return caps.state || (d.on ? 'On' : 'Off');
      if (d.type === 'fan') return d.on ? 'On · ' + (d.brightness || 0) + '%' : 'Off';
      if (d.type === 'switch') return d.on ? 'On' : 'Off';
    }
    const flags = capabilityFlags(d);
    if (flags && flags.power === false) return 'Online';
    if (!d.on) return 'Off';
    const bright = d.brightness == null || d.brightness === '' ? null : d.brightness + '%';
    switch (d.type) {
      case 'light': return bright ? 'On · ' + bright : 'On';
      case 'fan': return 'On · ' + (d.speed || '');
      case 'thermostat': return d.temp + '°F · ' + (d.mode || '');
      case 'plug': return 'On · ' + (d.powerDraw || 0) + 'W';
      case 'lock': return d.locked !== false ? 'Locked' : 'Unlocked';
      case 'speaker': return 'Playing';
      default:
        if (d.source === 'smart' || flags) return bright ? 'On · ' + bright : 'On';
        return 'On';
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
      const onBrightness = () => {
        const device = findDeviceByKey(slider.dataset.deviceKey);
        if (!device) return;
        const range = brightnessRange(device);
        if (!range) return;
        const clamped = clampInt(slider.value, range.min, range.max);
        if (String(clamped) !== String(slider.value)) slider.value = String(clamped);
        slider.setAttribute('aria-valuenow', String(clamped));
        const valueEl = slider.parentElement.querySelector('.slider-value');
        scheduleRangeCommit(device, 'brightness', clamped, valueEl);
      };
      slider.addEventListener('input', onBrightness);
      slider.addEventListener('change', onBrightness);
      slider.addEventListener('click', (e) => e.stopPropagation());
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
        if (btn.dataset.haAction === 'set_temperature') {
          const current = device.capabilities && device.capabilities.temperature != null
            ? Number(device.capabilities.temperature) : 72;
          const next = btn.dataset.tempDir === 'up' ? current + 1 : current - 1;
          updateDevice(device, {
            smartAction: 'set_temperature',
            smartValue: next,
            capabilities: { temperature: next },
            on: true,
          });
          return;
        }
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
        if (!device || device.type !== 'lock') return;
        if (device.provider === 'homeassistant') updateDevice(device, { on: !device.on });
        else updateDevice(device, { locked: !device.locked });
      });
      lockEl.style.cursor = 'pointer';
    });

    container.querySelectorAll('input[type="range"][data-prop="colorTemp"]').forEach(slider => {
      const onTemp = () => {
        const device = findDeviceByKey(slider.dataset.deviceKey);
        if (!device) return;
        const range = colorTempRange(device);
        if (!range) return;
        const clamped = clampInt(slider.value, range.min, range.max);
        if (String(clamped) !== String(slider.value)) slider.value = String(clamped);
        const valueEl = slider.parentElement.querySelector('.slider-value');
        scheduleRangeCommit(device, 'colorTemp', clamped, valueEl);
      };
      slider.addEventListener('input', onTemp);
      slider.addEventListener('change', onTemp);
      slider.addEventListener('click', (e) => e.stopPropagation());
    });

    container.querySelectorAll('input[type="range"][data-prop="position"], input[type="range"][data-prop="volume"]').forEach(slider => {
      slider.addEventListener('input', () => {
        const valueEl = slider.parentElement.querySelector('.slider-value');
        if (valueEl) valueEl.textContent = slider.value + '%';
      });
      slider.addEventListener('change', () => {
        const device = findDeviceByKey(slider.dataset.deviceKey);
        if (!device) return;
        const number = parseInt(slider.value, 10);
        if (slider.dataset.prop === 'position') {
          updateDevice(device, {
            smartAction: 'set_position',
            smartValue: number,
            capabilities: { current_position: number },
            on: number > 0,
          }, { render: false });
        } else if (slider.dataset.prop === 'volume') {
          updateDevice(device, {
            smartAction: 'set_volume',
            smartValue: number,
            capabilities: { volume_level: number / 100 },
          }, { render: false });
        }
      });
    });

    container.querySelectorAll('input[type="color"][data-prop="color"]').forEach(input => {
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('change', () => {
        const device = findDeviceByKey(input.dataset.deviceKey);
        if (!device) return;
        const hex = String(input.value || '').toLowerCase();
        if (!/^#[0-9a-f]{6}$/.test(hex)) return;
        const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
        const patch = {
          smartAction: 'set_color',
          smartValue: hex,
          color: { r: rgb[0], g: rgb[1], b: rgb[2], hex: hex },
          on: true,
        };
        if (device.provider === 'homeassistant') patch.capabilities = { rgb_color: rgb };
        updateDevice(device, patch, { render: false }).then(() => refreshAllViews());
      });
    });

    container.querySelectorAll('[data-ha-action]').forEach(btn => {
      if (btn.dataset.haAction === 'set_temperature') return;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const device = findDeviceByKey(btn.dataset.deviceKey);
        if (!device) return;
        const action = btn.dataset.haAction;
        if (action === 'set_hvac_mode') {
          const mode = btn.dataset.hvac;
          updateDevice(device, {
            smartAction: 'set_hvac_mode',
            smartValue: mode,
            capabilities: { hvac_mode: mode, state: mode },
            on: mode !== 'off',
          });
          return;
        }
        const patch = { smartAction: action };
        if (action === 'open' || action === 'play') patch.on = true;
        if (action === 'close') {
          patch.on = false;
          patch.capabilities = { current_position: 0 };
        }
        if (action === 'pause') patch.on = true;
        updateDevice(device, patch);
      });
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

    container.querySelectorAll('[data-rename-key]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const device = findDeviceByKey(btn.dataset.renameKey);
        if (!device) return;
        openInlineRename(btn.closest('.device-name-row'), device);
      });
    });

    container.querySelectorAll('.device-card[data-device-key]').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button, input, a, select, textarea, label, .toggle-switch, .lock-status')) return;
        openDeviceDetail(card.dataset.deviceKey);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.target !== card) return;
        e.preventDefault();
        openDeviceDetail(card.dataset.deviceKey);
      });
    });
  }

  function scheduleRangeCommit(device, prop, clamped, labelEl) {
    const suffix = prop === 'brightness' ? '%' : 'K';
    if (labelEl) labelEl.textContent = clamped + suffix;
    const timers = prop === 'brightness' ? brightnessTimers : colorTempTimers;
    clearTimeout(timers.get(device.key));
    const timer = setTimeout(() => {
      timers.delete(device.key);
      const current = prop === 'brightness' ? device.brightness : device.colorTemp;
      if (Number(current) === clamped) return;
      const patch = prop === 'brightness'
        ? { brightness: clamped }
        : { colorTemp: clamped, on: true };
      updateDevice(device, patch, { render: false }).then(() => {
        if (!timers.has(device.key)) refreshAllViews();
      });
    }, CONTROL_DEBOUNCE_MS);
    timers.set(device.key, timer);
  }

  function openInlineRename(row, device) {
    if (!row || !device) return;
    const inputId = 'rename-' + String(device.key).replace(/[^a-zA-Z0-9_-]/g, '');
    const reset = device.vendorName
      ? '<button type="button" data-reset-name>Reset</button>'
      : '';
    row.innerHTML = `
      <form class="device-rename-form">
        <label class="sr-only" for="${escapeHtml(inputId)}">Name for ${escapeHtml(device.name)}</label>
        <input id="${escapeHtml(inputId)}" maxlength="100" value="${escapeHtml(device.name)}" aria-label="Device name">
        <button type="submit">Save</button>
        ${reset}
        <button type="button" data-cancel-rename>Cancel</button>
      </form>`;
    const input = row.querySelector('input');
    const form = row.querySelector('form');
    if (input) {
      input.focus();
      input.select();
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          refreshAllViews();
        }
      });
    }
    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        e.stopPropagation();
        commitRename(device, input ? input.value : '');
      });
    }
    const resetBtn = row.querySelector('[data-reset-name]');
    if (resetBtn) {
      resetBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        commitRename(device, '');
      });
    }
    const cancelBtn = row.querySelector('[data-cancel-rename]');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        refreshAllViews();
      });
    }
  }

  function commitRename(device, raw) {
    const name = String(raw == null ? '' : raw).trim().slice(0, 100);
    if (name && name === device.name) {
      refreshAllViews();
      return;
    }
    if (!name && (!device.vendorName || device.name === device.vendorName)) {
      refreshAllViews();
      return;
    }
    updateDevice(device, { name: name });
  }

  function bindDeviceDetail() {
    const modal = document.getElementById('deviceDetailModal');
    if (!modal || modal.dataset.bound === '1') return;
    modal.dataset.bound = '1';
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeDeviceDetail();
    });
    const closeBtn = document.getElementById('deviceDetailClose');
    if (closeBtn) closeBtn.addEventListener('click', closeDeviceDetail);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && openDetailKey) closeDeviceDetail();
    });
  }

  function openDeviceDetail(key) {
    const device = findDeviceByKey(key);
    if (!device) return;
    openDetailKey = device.key;
    const modal = document.getElementById('deviceDetailModal');
    if (modal) modal.hidden = false;
    renderDeviceDetail();
    const dialog = document.getElementById('deviceDetailDialog');
    if (dialog) dialog.focus();
  }

  function closeDeviceDetail() {
    openDetailKey = null;
    const modal = document.getElementById('deviceDetailModal');
    if (modal) modal.hidden = true;
    const body = document.getElementById('deviceDetailBody');
    if (body) body.innerHTML = '';
  }

  function segmentIndexList(seg) {
    if (!seg || !seg.index) return [];
    const min = Number(seg.index.min);
    const max = Number(seg.index.max);
    if (!Number.isFinite(min) || !Number.isFinite(max) || max < min || (max - min) > 200) return [];
    const list = [];
    for (let i = min; i <= max; i += 1) list.push(i);
    return list;
  }

  function sceneEntry(device) {
    const flags = capabilityFlags(device) || {};
    const wantsScenes = !!flags.scenes;
    const wantsDiy = !!flags.diy_scenes;
    if (!wantsScenes && !wantsDiy) return { scenes: [], diy: [], ready: true, error: '', skipped: true };
    const cached = sceneCache.get(device.key);
    if (cached) return cached;
    if (guestMode || device.source !== 'smart') {
      const entry = {
        scenes: wantsScenes ? (device.demoScenes || []) : [],
        diy: wantsDiy ? (device.demoDiyScenes || []) : [],
        ready: true,
        error: '',
      };
      sceneCache.set(device.key, entry);
      return entry;
    }
    const entry = { scenes: [], diy: [], ready: false, error: '' };
    sceneCache.set(device.key, entry);
    loadRemoteScenes(device, wantsScenes, wantsDiy).then(result => {
      entry.scenes = result.scenes;
      entry.diy = result.diy;
      entry.error = result.error;
      entry.ready = true;
      if (openDetailKey === device.key) renderDeviceDetail();
    });
    return entry;
  }

  async function loadRemoteScenes(device, wantsScenes, wantsDiy) {
    const id = encodeURIComponent(device.id);
    const scenes = [];
    const diy = [];
    const errors = [];
    if (wantsScenes) {
      const result = await apiRequest('/smart/devices/' + id + '/scenes', { method: 'GET' });
      if (!guestMode && result.ok && result.data && Array.isArray(result.data.scenes)) scenes.push.apply(scenes, result.data.scenes);
      else if (!guestMode) errors.push(result.error || 'Could not load scenes.');
    }
    if (wantsDiy && !guestMode) {
      const result = await apiRequest('/smart/devices/' + id + '/diy-scenes', { method: 'GET' });
      if (result.ok && result.data && Array.isArray(result.data.diy_scenes)) diy.push.apply(diy, result.data.diy_scenes);
      else errors.push(result.error || 'Could not load DIY scenes.');
    }
    return { scenes: scenes, diy: diy, error: errors.join(' ') };
  }

  function sceneIsActive(device, kind, scene, index) {
    return chosenScene.get(device.key) === kind + ':' + index
      || device.activeScene === kind + ':' + scene.name;
  }

  function renderSceneButtons(device, kind, scenes) {
    return scenes.map((scene, index) => {
      const active = sceneIsActive(device, kind, scene, index) ? ' active' : '';
      const label = scene && scene.name ? scene.name : 'Scene';
      return `<button type="button" class="scene-chip${active}" data-scene-kind="${kind}" data-scene-index="${index}">${escapeHtml(label)}</button>`;
    }).join('');
  }

  async function refreshSmartDevice(device) {
    if (guestMode || device.source !== 'smart') {
      showToast('Sample data stays in this tab. Refresh uses the TwiLight API on a real account.', 'info');
      return;
    }
    const result = await apiRequest('/smart/devices/' + encodeURIComponent(device.id) + '/refresh', {
      method: 'POST',
      body: '{}',
    });
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      device.controlError = result.error || 'Could not refresh that device.';
      showToast(device.controlError, 'error');
      refreshAllViews();
      return;
    }
    device.controlError = '';
    if (result.data && result.data.device) mergeServerDevice(device, result.data.device);
    sceneCache.delete(device.key);
    showToast(result.data && result.data.cached ? 'State is up to date' : 'Device refreshed', 'success');
    refreshAllViews();
  }

  function applySceneAction(device, kind, scene, index) {
    const action = kind === 'diy' ? 'set_diy_scene' : 'set_scene';
    chosenScene.set(device.key, kind + ':' + index);
    if (guestMode || device.source !== 'smart') {
      device.on = true;
      device.activeScene = kind + ':' + (scene.name || '');
      device.controlError = '';
      showToast((scene.name || 'Scene') + ' saved in this demo.', 'info');
      refreshAllViews();
      return;
    }
    updateDevice(device, { smartAction: action, smartValue: scene.value, on: true });
  }

  function applySegmentAction(device, kind) {
    const body = document.getElementById('deviceDetailBody');
    const picked = (segmentSelection.get(device.key) || []).slice();
    if (!picked.length) {
      device.controlError = 'Pick at least one segment.';
      showToast(device.controlError, 'error');
      refreshAllViews();
      return;
    }
    const flags = capabilityFlags(device) || {};
    const seg = flags.segments || {};
    let patch;
    if (kind === 'color') {
      const input = body && body.querySelector('[data-prop="segment-color"]');
      const hex = String(input && input.value || '').toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(hex)) {
        device.controlError = 'Choose a segment color.';
        showToast(device.controlError, 'error');
        refreshAllViews();
        return;
      }
      patch = {
        smartAction: 'set_segment_color',
        smartValue: { segment: picked, rgb: hex },
        on: true,
        color: { hex: hex },
      };
    } else {
      const range = seg.brightness ? normalizeRange(seg.brightness, 0, 100) : { min: 0, max: 100 };
      const input = body && body.querySelector('[data-prop="segment-brightness"]');
      const brightness = clampInt(input ? input.value : range.max, range.min, range.max);
      patch = {
        smartAction: 'set_segment_brightness',
        smartValue: { segment: picked, brightness: brightness },
        on: true,
      };
    }
    if (guestMode || device.source !== 'smart') {
      applyDevicePatch(device, patch);
      device.controlError = '';
      showToast('Segments saved in this demo.', 'info');
      refreshAllViews();
      return;
    }
    updateDevice(device, patch);
  }

  function renderDeviceDetail() {
    const body = document.getElementById('deviceDetailBody');
    const modal = document.getElementById('deviceDetailModal');
    if (!body || !modal) return;
    const device = openDetailKey ? findDeviceByKey(openDetailKey) : null;
    if (!device) {
      closeDeviceDetail();
      return;
    }
    const key = escapeHtml(device.key);
    const name = escapeHtml(device.name);
    const flags = capabilityFlags(device) || {};
    const power = showsPower(device);
    const sensor = isSensorDevice(device);
    const range = brightnessRange(device);
    const tempRange = colorTempRange(device);
    const showColor = showsColorControl(device);
    const scenes = sceneEntry(device);
    const segments = flags.segments && typeof flags.segments === 'object' ? flags.segments : null;
    const indexes = segments ? segmentIndexList(segments) : [];
    const selected = segmentSelection.get(device.key) || [];
    const showRefresh = device.provider === 'govee';
    const vendor = device.vendorName
      ? `<p class="device-vendor">Original name: ${escapeHtml(device.vendorName)}</p>`
      : '';
    const reset = device.vendorName
      ? '<button type="button" class="btn-danger-quiet" data-detail-reset>Reset to original</button>'
      : '';
    const offline = device.online === false ? '<span class="offline-badge">Offline</span>' : '';
    const error = device.controlError
      ? `<p class="device-inline-error" role="alert">${escapeHtml(device.controlError)}</p>`
      : '';
    const toggle = power
      ? `<div class="toggle-switch${device.on ? ' on' : ''}" data-device-key="${key}" role="switch" aria-checked="${device.on ? 'true' : 'false'}" aria-label="Toggle ${name}" tabindex="0"></div>`
      : '';
    let controls = '';
    if (sensor) controls += renderSensorReadout(device);
    if (range) controls += renderBrightnessSlider(device, key, name);
    if (showColor) {
      const hex = deviceColorHex(device);
      controls += `
        <div class="slider-control">
          <label for="detail-color-${key}">Color</label>
          <input type="color" id="detail-color-${key}" value="${hex}" data-device-key="${key}" data-prop="color" aria-label="Color for ${name}">
        </div>`;
    }
    if (tempRange) {
      const current = device.colorTemp == null ? Math.round((tempRange.min + tempRange.max) / 2) : clampInt(device.colorTemp, tempRange.min, tempRange.max);
      controls += `
        <div class="slider-control">
          <label for="detail-temp-${key}">Color temperature</label>
          <input type="range" id="detail-temp-${key}" min="${tempRange.min}" max="${tempRange.max}" step="1" value="${current}" data-device-key="${key}" data-prop="colorTemp" aria-label="Color temperature for ${name}">
          <span class="slider-value">${current}K</span>
        </div>`;
    }
    let sceneBlock = '';
    if (!scenes.skipped) {
      const sceneButtons = scenes.ready
        ? (scenes.scenes.length ? renderSceneButtons(device, 'scene', scenes.scenes) : '<p class="device-detail-note">No scenes returned.</p>')
        : skeletonSceneChips();
      const diyButtons = !flags.diy_scenes ? '' : (scenes.ready
        ? (scenes.diy.length ? renderSceneButtons(device, 'diy', scenes.diy) : '<p class="device-detail-note">No DIY scenes returned.</p>')
        : skeletonSceneChips());
      const sceneError = scenes.error ? `<p class="device-inline-error" role="alert">${escapeHtml(scenes.error)}</p>` : '';
      sceneBlock = `
        <div class="device-detail-section">
          <h4>Scenes</h4>
          <div class="scene-chip-row"${scenes.ready ? '' : ' aria-busy="true"'}>${sceneButtons}</div>
          ${flags.diy_scenes ? `<h4>DIY scenes</h4><div class="scene-chip-row"${scenes.ready ? '' : ' aria-busy="true"'}>${diyButtons}</div>` : ''}
          ${sceneError}
        </div>`;
    }
    let segmentBlock = '';
    if (indexes.length && (segments.color || segments.brightness)) {
      const boxes = indexes.map(index => {
        const checked = selected.indexOf(index) !== -1 ? ' checked' : '';
        return `<label class="segment-option"><input type="checkbox" data-segment-index="${index}"${checked}> ${index + 1}</label>`;
      }).join('');
      let segmentControls = '';
      if (segments.color) {
        segmentControls += `
          <div class="slider-control">
            <label for="segment-color-${key}">Segment color</label>
            <input type="color" id="segment-color-${key}" value="${deviceColorHex(device)}" data-prop="segment-color" aria-label="Segment color">
          </div>
          <button type="button" class="btn-admin-primary" data-segment-apply="color">Set segment color</button>`;
      }
      if (segments.brightness) {
        const bright = normalizeRange(segments.brightness, 0, 100);
        segmentControls += `
          <div class="slider-control">
            <label for="segment-bright-${key}">Segment brightness</label>
            <input type="range" id="segment-bright-${key}" min="${bright.min}" max="${bright.max}" step="1" value="${bright.max}" data-prop="segment-brightness" aria-label="Segment brightness">
            <span class="slider-value">${bright.max}%</span>
          </div>
          <button type="button" class="btn-admin-primary" data-segment-apply="brightness">Set segment brightness</button>`;
      }
      segmentBlock = `
        <div class="device-detail-section">
          <h4>Segments</h4>
          <div class="segment-actions">
            <button type="button" class="btn-sync-all" data-segment-all>Select all</button>
            <button type="button" class="btn-sync-all" data-segment-clear>Clear</button>
          </div>
          <div class="segment-grid">${boxes}</div>
          ${segmentControls}
        </div>`;
    }
    const refreshBtn = showRefresh
      ? '<button type="button" class="btn-sync-all" data-detail-refresh>Refresh state</button>'
      : '';
    body.innerHTML = `
      <div class="device-detail-head">
        <div class="device-icon">${getDeviceIcon(device.type)}</div>
        <div>
          <h3 id="deviceDetailTitle">${name}</h3>
          <p class="device-detail-status">${escapeHtml(getStatusText(device))}</p>
        </div>
        ${offline}
        ${toggle}
      </div>
      ${error}
      <div class="device-detail-toolbar">${refreshBtn}</div>
      ${controls ? `<div class="device-controls">${controls}</div>` : ''}
      ${sceneBlock}
      ${segmentBlock}
      <form class="device-detail-rename" autocomplete="off">
        <label for="detailDeviceName">Name</label>
        <input id="detailDeviceName" maxlength="100" value="${name}" aria-label="Device name">
        ${vendor}
        <div class="device-rename-actions">
          <button type="submit" class="btn-admin-primary">Save name</button>
          ${reset}
        </div>
      </form>`;
    attachDeviceListeners(body);
    const form = body.querySelector('.device-detail-rename');
    const nameInput = body.querySelector('#detailDeviceName');
    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        commitRename(device, nameInput ? nameInput.value : '');
      });
    }
    const resetBtn = body.querySelector('[data-detail-reset]');
    if (resetBtn) resetBtn.addEventListener('click', () => commitRename(device, ''));
    const refresh = body.querySelector('[data-detail-refresh]');
    if (refresh) refresh.addEventListener('click', () => refreshSmartDevice(device));
    body.querySelectorAll('[data-scene-kind]').forEach(btn => {
      btn.addEventListener('click', () => {
        const kind = btn.dataset.sceneKind === 'diy' ? 'diy' : 'scene';
        const index = Number(btn.dataset.sceneIndex);
        const list = kind === 'diy' ? scenes.diy : scenes.scenes;
        const scene = list[index];
        if (!scene) return;
        applySceneAction(device, kind, scene, index);
      });
    });
    body.querySelectorAll('[data-segment-index]').forEach(box => {
      box.addEventListener('change', () => {
        const picked = [];
        body.querySelectorAll('[data-segment-index]').forEach(item => {
          if (item.checked) picked.push(Number(item.dataset.segmentIndex));
        });
        segmentSelection.set(device.key, picked);
      });
    });
    const selectAll = body.querySelector('[data-segment-all]');
    if (selectAll) {
      selectAll.addEventListener('click', () => {
        segmentSelection.set(device.key, indexes.slice());
        body.querySelectorAll('[data-segment-index]').forEach(box => { box.checked = true; });
      });
    }
    const clearSeg = body.querySelector('[data-segment-clear]');
    if (clearSeg) {
      clearSeg.addEventListener('click', () => {
        segmentSelection.set(device.key, []);
        body.querySelectorAll('[data-segment-index]').forEach(box => { box.checked = false; });
      });
    }
    body.querySelectorAll('[data-segment-apply]').forEach(btn => {
      btn.addEventListener('click', () => applySegmentAction(device, btn.dataset.segmentApply));
    });
    const segmentSlider = body.querySelector('[data-prop="segment-brightness"]');
    if (segmentSlider) {
      segmentSlider.addEventListener('input', () => {
        const valueEl = segmentSlider.parentElement.querySelector('.slider-value');
        if (valueEl) valueEl.textContent = segmentSlider.value + '%';
      });
    }
  }

  function refreshAllViews() {
    renderView(state.currentView);
    updateKPIs();
    if (openDetailKey) renderDeviceDetail();
  }

  // =============================================
  // RENDER: ROOMS SCROLL (dashboard)
  // =============================================
  function renderRoomsScroll() {
    const container = document.getElementById('roomsScroll');
    if (!container) return;
    if (!guestMode && !homeReady) {
      container.innerHTML = skeletonDashboardRoomCards(4);
      container.setAttribute('aria-busy', 'true');
      return;
    }
    container.removeAttribute('aria-busy');
    container.innerHTML = state.rooms.map(room => {
      const devicesInRoom = state.devices.filter(d => d.room === room.name);
      const activeCount = devicesInRoom.filter(d => d.on).length;
      return `
        <div class="room-card" data-room-filter="${escapeHtml(room.name)}" tabindex="0" role="button" aria-label="${escapeHtml(room.name)}: ${devicesInRoom.length} devices, ${activeCount} active">
          <div class="room-card-icon">${getRoomIcon(room.icon)}</div>
          <div class="room-card-name">${escapeHtml(room.name)}</div>
          <div class="room-card-meta">${devicesInRoom.length} devices · <span class="active-count">${activeCount} active</span></div>
        </div>`;
    }).join('');
    bindRoomFilterCards(container);
  }

  function openRoomDevices(roomName) {
    state.activeRoomFilter = roomName || 'all';
    if (window.location.hash !== '#devices') window.location.hash = '#devices';
    else renderDevicesView();
  }

  function bindRoomFilterCards(root) {
    if (!root) return;
    root.querySelectorAll('[data-room-filter]').forEach(card => {
      const go = (e) => {
        if (e) e.stopPropagation();
        openRoomDevices(card.getAttribute('data-room-filter'));
      };
      card.addEventListener('click', go);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go(e);
        }
      });
    });
  }

  // =============================================
  // RENDER: SCENES GRID (dashboard)
  // =============================================
  function sceneIconLabel(scene) {
    return scene.icon || scene.emoji || '★';
  }

  function sceneActionCount(scene) {
    if (scene.action_count != null) return Number(scene.action_count) || 0;
    return (scene.actions || []).length;
  }

  function sceneMeta(scene) {
    if (guestMode && scene.desc) return scene.desc;
    const count = sceneActionCount(scene);
    return count === 1 ? '1 action' : count + ' actions';
  }

  function scenesAreLoading() {
    return !guestMode && !scenesLoaded;
  }

  function skeletonSceneCards(count) {
    return Array(count).fill(0).map(() => `
      <div class="scene-card skeleton-card" aria-hidden="true">
        <div class="scene-icon skeleton"></div>
        <div class="skeleton skeleton-text" style="width:70%;margin-left:auto;margin-right:auto;"></div>
        <div class="skeleton skeleton-text" style="width:50%;margin-left:auto;margin-right:auto;"></div>
      </div>`).join('');
  }

  function skeletonSceneDetailCards(count) {
    return Array(count).fill(0).map(() => `
      <div class="scene-detail-card skeleton-card" aria-hidden="true">
        <div class="scene-detail-header">
          <div class="scene-icon skeleton"></div>
          <div class="skeleton skeleton-text" style="width:50%;"></div>
        </div>
        <div class="skeleton skeleton-text" style="width:40%;"></div>
        <div class="skeleton skeleton-row"></div>
        <div class="skeleton skeleton-row"></div>
      </div>`).join('');
  }

  function emptyScenesHtml() {
    if (scenesLoadError) {
      return `
        <div class="home-empty">
          <h3>Couldn't load scenes</h3>
          <p>${escapeHtml(scenesLoadError)}</p>
        </div>`;
    }
    return `
      <div class="home-empty">
        <h3>No scenes yet</h3>
        <button type="button" class="auth-submit-btn home-empty-action" data-new-scene>New scene</button>
      </div>`;
  }

  function bindNewSceneButtons(root) {
    if (!root) return;
    root.querySelectorAll('[data-new-scene]').forEach(btn => {
      btn.addEventListener('click', () => openNewSceneEditor());
    });
  }

  function renderScenesGrid() {
    const container = document.getElementById('scenesGrid');
    const empty = document.getElementById('dashboardScenesEmpty');
    if (!container) return;
    if (scenesAreLoading()) {
      if (empty) empty.innerHTML = '';
      container.innerHTML = skeletonSceneCards(4);
      container.setAttribute('aria-busy', 'true');
      return;
    }
    container.removeAttribute('aria-busy');
    if (!state.scenes.length) {
      container.innerHTML = '';
      if (empty) {
        empty.innerHTML = emptyScenesHtml();
        bindNewSceneButtons(empty);
      }
      return;
    }
    if (empty) empty.innerHTML = '';
    container.innerHTML = state.scenes.map(scene => {
      const status = sceneActivateStatus[String(scene.id)];
      const statusHtml = status && status.kind !== 'ok'
        ? `<div class="scene-status ${escapeHtml(status.kind)}">${escapeHtml(status.text)}</div>`
        : '';
      return `
      <div class="scene-card" data-scene="${escapeHtml(scene.id)}" tabindex="0" role="button" aria-label="Activate ${escapeHtml(scene.name)}">
        <div class="scene-icon">${escapeHtml(sceneIconLabel(scene))}</div>
        <div class="scene-name">${escapeHtml(scene.name)}</div>
        <div class="scene-desc">${escapeHtml(sceneMeta(scene))}</div>
        ${statusHtml}
      </div>`;
    }).join('');

    container.querySelectorAll('.scene-card').forEach(card => {
      card.addEventListener('click', () => activateScene(card.dataset.scene));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activateScene(card.dataset.scene);
        }
      });
    });
  }

  function sceneActivateMessage(result) {
    const status = result && result.status;
    const succeeded = result && result.succeeded != null ? result.succeeded : 0;
    const failed = result && result.failed != null ? result.failed : 0;
    if (status === 'ok') return { kind: 'ok', text: 'Scene activated' };
    if (status === 'partial') return { kind: 'partial', text: 'Partial · ' + succeeded + ' succeeded, ' + failed + ' failed' };
    return { kind: 'error', text: 'Scene failed' };
  }

  async function activateScene(sceneId) {
    const scene = state.scenes.find(s => String(s.id) === String(sceneId));
    if (!scene) return;

    document.querySelectorAll(`.scene-card[data-scene="${sceneId}"], .scene-detail-card[data-scene="${sceneId}"]`).forEach(card => {
      card.classList.add('activating');
      setTimeout(() => card.classList.remove('activating'), 800);
    });

    if (guestMode) {
      (scene.actions || []).forEach(action => {
        if (action.deviceId != null) {
          const device = findDeviceByKey('local:' + action.deviceId);
          if (device && action.set) Object.assign(device, action.set);
          return;
        }
        applyDemoSceneCommand(action);
      });
      showToast(scene.name + ' activated', 'success');
      setTimeout(() => refreshAllViews(), 300);
      return;
    }

    const result = await apiRequest('/scenes/' + encodeURIComponent(sceneId) + '/activate', { method: 'POST' });
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      const message = routeMissingMessage(result, "Scenes aren't available on the server yet.");
      sceneActivateStatus[String(sceneId)] = { kind: 'error', text: message };
      showToast(message, result.status === 404 ? 'info' : 'error');
      renderScenesGrid();
      if (state.currentView === 'scenes') renderScenesView();
      return;
    }
    const payload = result.data || {};
    const feedback = sceneActivateMessage(payload);
    sceneActivateStatus[String(sceneId)] = feedback;
    if (feedback.kind === 'ok') showToast(scene.name + ' activated', 'success');
    else if (feedback.kind === 'partial') showToast(feedback.text, 'info');
    else showToast(feedback.text, 'error');
    await loadHomeDevices();
    renderScenesGrid();
    if (state.currentView === 'scenes') renderScenesView();
  }

  function applyDemoSceneCommand(action) {
    const key = action.smart_device_id != null
      ? 'smart:' + action.smart_device_id
      : (action.device_id != null ? 'local:' + action.device_id : action.device_key);
    const device = findDeviceByKey(key);
    if (!device) return;
    if (action.command === 'on') device.on = true;
    else if (action.command === 'off') device.on = false;
    else if (action.command === 'toggle') device.on = !device.on;
    else if (action.command === 'brightness') {
      device.on = true;
      device.brightness = Number(action.value);
    } else if (action.command === 'color_temp') {
      device.colorTemp = Number(action.value);
    } else if (action.command === 'color') {
      device.color = { hex: String(action.value || '') };
    }
  }

  // =============================================
  // RENDER: ROOMS VIEW
  // =============================================
  function renderRoomsView() {
    const container = document.getElementById('roomsViewGrid');
    const empty = document.getElementById('roomsEmpty');
    if (!container) return;
    if (!guestMode && !homeReady) {
      container.innerHTML = skeletonRoomDetailCards(4);
      container.setAttribute('aria-busy', 'true');
      if (empty) empty.innerHTML = '';
      return;
    }
    container.removeAttribute('aria-busy');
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
        <div class="room-detail-card" data-room-card="${escapeHtml(room.name)}">
          <div class="room-detail-header" data-room-filter="${escapeHtml(room.name)}" tabindex="0" role="button" aria-label="Show ${escapeHtml(room.name)} devices">
            <div class="room-detail-icon">${getRoomIcon(room.icon)}</div>
            <div>
              <div class="room-detail-name">${escapeHtml(room.name)}</div>
              <div class="room-detail-count">${devicesInRoom.length} devices · ${activeCount} active</div>
            </div>
          </div>
          <div class="room-devices-list">
            ${devicesInRoom.map(d => `
              <button type="button" class="room-device-item" data-device-key="${escapeHtml(d.key)}" aria-label="Open ${escapeHtml(d.name)}">
                <div class="device-mini-name">
                  ${getDeviceIcon(d.type)}
                  ${escapeHtml(d.name)}
                </div>
                <span class="room-device-trail">
                  <span class="status-dot${d.on ? ' on' : ''}"></span>
                  <span class="room-device-chevron" aria-hidden="true">›</span>
                </span>
              </button>
            `).join('')}
          </div>
        </div>`;
    }).join('');
    container.querySelectorAll('.room-device-item[data-device-key]').forEach(item => {
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        openDeviceDetail(item.dataset.deviceKey);
      });
    });
    container.querySelectorAll('.room-detail-card[data-room-card]').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.room-device-item')) return;
        openRoomDevices(card.getAttribute('data-room-card'));
      });
    });
    bindRoomFilterCards(container);
  }

  // =============================================
  // RENDER: DEVICES VIEW
  // =============================================
  function renderDevicesView() {
    const empty = document.getElementById('devicesEmpty');
    const filters = document.getElementById('filterBar');
    const roomFilters = document.getElementById('roomFilterBar');
    const grid = document.getElementById('allDevicesGrid');
    if (!guestMode && !homeReady) {
      if (empty) empty.innerHTML = '';
      if (filters) filters.hidden = true;
      if (roomFilters) roomFilters.hidden = true;
      if (grid) {
        grid.innerHTML = skeletonDeviceCards(6);
        grid.setAttribute('aria-busy', 'true');
      }
      return;
    }
    if (grid) grid.removeAttribute('aria-busy');
    if (homeIsEmpty()) {
      if (filters) filters.hidden = true;
      if (roomFilters) roomFilters.hidden = true;
      if (grid) grid.innerHTML = '';
      if (empty) {
        empty.innerHTML = emptyHomeHtml();
        bindEmptyActions(empty);
      }
      return;
    }
    if (empty) empty.innerHTML = '';
    if (filters) filters.hidden = false;
    if (roomFilters) roomFilters.hidden = false;
    renderFilterBar();
    renderRoomFilterBar();
    renderAllDevices();
  }

  function renderFilterBar() {
    const container = document.getElementById('filterBar');
    if (!container) return;
    const labels = {
      all: 'All', light: 'Lights', switch: 'Switches', fan: 'Fans', climate: 'Climate',
      thermostat: 'Thermostat', plug: 'Plugs', lock: 'Locks', cover: 'Covers',
      media_player: 'Media', speaker: 'Speakers', sensor: 'Sensors',
    };
    const order = ['all', 'light', 'fan', 'thermostat', 'plug', 'lock', 'speaker', 'sensor', 'switch', 'climate', 'cover', 'media_player'];
    const present = { all: true };
    state.devices.forEach(d => { if (d.type) present[d.type] = true; });
    Object.keys(present).forEach(t => {
      if (order.indexOf(t) === -1) order.push(t);
    });
    const types = order.filter(t => present[t]);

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

  function renderRoomFilterBar() {
    const container = document.getElementById('roomFilterBar');
    if (!container) return;
    const rooms = ['all'].concat(state.rooms.map(r => r.name));
    if (state.activeRoomFilter !== 'all' && rooms.indexOf(state.activeRoomFilter) === -1) {
      state.activeRoomFilter = 'all';
    }
    container.innerHTML = rooms.map(name => {
      const active = state.activeRoomFilter === name;
      if (name !== 'all' && active) {
        return `<span class="room-filter-chip">
          ${escapeHtml(name)}
          <button type="button" class="room-filter-clear" data-clear-room-filter aria-label="Clear room filter">×</button>
        </span>`;
      }
      const label = name === 'all' ? 'All rooms' : name;
      return `<button type="button" class="filter-btn${active ? ' active' : ''}" data-room-pill="${escapeHtml(name)}">${escapeHtml(label)}</button>`;
    }).join('');
    container.querySelectorAll('[data-room-pill]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeRoomFilter = btn.getAttribute('data-room-pill') || 'all';
        renderDevicesView();
      });
    });
    const clear = container.querySelector('[data-clear-room-filter]');
    if (clear) {
      clear.addEventListener('click', () => {
        state.activeRoomFilter = 'all';
        renderDevicesView();
      });
    }
  }

  function renderAllDevices() {
    const container = document.getElementById('allDevicesGrid');
    if (!container) return;

    let filtered = state.devices;
    if (state.activeFilter !== 'all') {
      filtered = filtered.filter(d => d.type === state.activeFilter);
    }
    if (state.activeRoomFilter !== 'all') {
      filtered = filtered.filter(d => d.room === state.activeRoomFilter);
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
  function describeSceneAction(action) {
    if (guestMode && action.deviceId != null) {
      const dev = findDeviceByKey('local:' + action.deviceId);
      if (!dev) return '';
      const set = action.set || {};
      const bits = [];
      if (set.on === true) bits.push('on');
      if (set.on === false) bits.push('off');
      if (set.brightness != null) bits.push('brightness ' + set.brightness + '%');
      if (set.locked === true) bits.push('lock');
      if (set.speed) bits.push(String(set.speed).toLowerCase());
      return bits.length ? dev.name + ' · ' + bits.join(', ') : dev.name;
    }
    const key = action.smart_device_id != null ? 'smart:' + action.smart_device_id : 'local:' + action.device_id;
    const device = findDeviceByKey(key);
    const name = action.device_name || (device ? device.name : 'Device');
    let command = action.command || '';
    if (action.value != null && action.value !== '') {
      if (command === 'brightness') command += ' ' + action.value + '%';
      else if (command === 'color_temp') command += ' ' + action.value + 'K';
      else if (command === 'color') command += ' ' + action.value;
    }
    return name + ' · ' + command;
  }

  function renderScenesView() {
    renderSceneEditor();
    const container = document.getElementById('scenesViewGrid');
    const empty = document.getElementById('scenesEmpty');
    if (!container) return;
    if (scenesAreLoading()) {
      if (empty) empty.innerHTML = '';
      container.innerHTML = skeletonSceneDetailCards(4);
      container.setAttribute('aria-busy', 'true');
      return;
    }
    container.removeAttribute('aria-busy');
    if (!state.scenes.length) {
      container.innerHTML = '';
      if (empty) {
        empty.innerHTML = emptyScenesHtml();
        bindNewSceneButtons(empty);
      }
      return;
    }
    if (empty) empty.innerHTML = '';
    container.innerHTML = state.scenes.map(scene => {
      const lines = (scene.actions || []).map(describeSceneAction).filter(Boolean);
      const status = sceneActivateStatus[String(scene.id)];
      const statusHtml = status && status.kind !== 'ok'
        ? `<div class="scene-status ${escapeHtml(status.kind)}">${escapeHtml(status.text)}</div>`
        : '';
      const confirming = isPendingConfirm('scene', scene.id);
      const deleteControls = confirming
        ? inlineConfirmHtml('scene', scene.id)
        : `<button type="button" class="btn-danger-quiet" data-delete-scene="${escapeHtml(scene.id)}">Delete</button>`;
      return `
        <div class="scene-detail-card" data-scene="${escapeHtml(scene.id)}" tabindex="0" role="button" aria-label="Activate ${escapeHtml(scene.name)}">
          <div class="scene-detail-header">
            <span class="scene-detail-emoji">${escapeHtml(sceneIconLabel(scene))}</span>
            <span class="scene-detail-name">${escapeHtml(scene.name)}</span>
          </div>
          <div class="scene-detail-desc">${escapeHtml(sceneMeta(scene))}</div>
          <div class="scene-devices-list">
            ${lines.map(n => `<div class="scene-device-item">· ${escapeHtml(n)}</div>`).join('')}
          </div>
          ${statusHtml}
          <div class="scene-detail-actions">
            <button type="button" class="scene-activate-btn" data-scene="${escapeHtml(scene.id)}">Activate</button>
            <button type="button" class="btn-sync-all" data-edit-scene="${escapeHtml(scene.id)}">Edit</button>
            ${deleteControls}
          </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.scene-detail-card[data-scene]').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button, .inline-confirm')) return;
        activateScene(card.dataset.scene);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.target !== card) return;
        e.preventDefault();
        activateScene(card.dataset.scene);
      });
    });
    container.querySelectorAll('.scene-activate-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        activateScene(btn.dataset.scene);
      });
    });
    container.querySelectorAll('[data-edit-scene]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openSceneEditor(btn.getAttribute('data-edit-scene'));
      });
    });
    container.querySelectorAll('[data-delete-scene]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        requestInlineConfirm('scene', btn.getAttribute('data-delete-scene'));
      });
    });
    bindInlineConfirms(container, (kind, id) => {
      if (kind === 'scene') deleteScene(id);
    });
  }

  function sceneDevices() {
    return state.devices.filter(device => !isSensorDevice(device));
  }

  function sceneCommandsForDevice(device) {
    const commands = commandsForDevice(device).slice();
    if (device && showsColorControl(device) && commands.indexOf('color') === -1) commands.push('color');
    if (guestMode && device && device.type === 'light' && commands.indexOf('color') === -1) commands.push('color');
    return commands.length ? commands : ['on', 'off'];
  }

  function sceneCommandLabel(command) {
    if (command === 'on') return 'On';
    if (command === 'off') return 'Off';
    if (command === 'brightness') return 'Brightness';
    if (command === 'color') return 'Color';
    if (command === 'color_temp') return 'Color temp';
    if (command === 'toggle') return 'Toggle';
    return command;
  }

  function blankScene() {
    return {
      id: null,
      name: '',
      icon: '',
      actions: [{ device_key: '', command: 'on', value: '' }],
    };
  }

  function draftFromScene(scene) {
    return {
      id: scene.id,
      name: scene.name || '',
      icon: scene.icon || scene.emoji || '',
      actions: (scene.actions || []).map(action => {
        if (action.deviceId != null) {
          const set = action.set || {};
          let command = 'on';
          let value = '';
          if (set.on === false) command = 'off';
          else if (set.brightness != null) {
            command = 'brightness';
            value = String(set.brightness);
          } else if (set.locked === true) command = 'on';
          return { device_key: 'local:' + action.deviceId, command: command, value: value };
        }
        return {
          device_key: action.smart_device_id != null ? 'smart:' + action.smart_device_id : 'local:' + action.device_id,
          command: action.command || 'on',
          value: action.value == null ? '' : String(action.value),
        };
      }),
    };
  }

  function readSceneDraft(form) {
    const name = form.querySelector('[data-field="name"]').value;
    const icon = form.querySelector('[data-field="icon"]').value;
    const actions = [];
    form.querySelectorAll('[data-action-row]').forEach(row => {
      actions.push({
        device_key: row.querySelector('[data-field="device"]').value,
        command: row.querySelector('[data-field="command"]').value,
        value: row.querySelector('[data-field="value"]').value,
      });
    });
    return { id: sceneDraft ? sceneDraft.id : null, name: name, icon: icon, actions: actions };
  }

  function sceneRequestBody(draft) {
    const actions = draft.actions.map(action => {
      const device = findDeviceByKey(action.device_key);
      const body = { command: action.command };
      if (device && device.source === 'smart') body.smart_device_id = device.id;
      else if (device) body.device_id = device.id;
      else if (String(action.device_key).indexOf('smart:') === 0) body.smart_device_id = Number(action.device_key.slice(6));
      else body.device_id = Number(String(action.device_key).replace('local:', ''));
      if (action.command === 'brightness' || action.command === 'color_temp') body.value = Number(action.value);
      if (action.command === 'color') body.value = String(action.value || '').trim();
      return body;
    });
    const body = { name: String(draft.name || '').trim(), actions: actions };
    const icon = String(draft.icon || '').trim();
    if (icon) body.icon = icon;
    return body;
  }

  function validateSceneDraft(draft) {
    if (!String(draft.name || '').trim()) return 'Name is required';
    if (String(draft.name).trim().length > 100) return 'Name too long (max 100 chars)';
    if (!draft.actions.length) return 'At least one action is required';
    if (draft.actions.length > 20) return 'Too many actions (max 20)';
    for (let i = 0; i < draft.actions.length; i++) {
      const action = draft.actions[i];
      const device = findDeviceByKey(action.device_key);
      if (!action.device_key || !device) return 'Action ' + (i + 1) + ': pick a device';
      if (isSensorDevice(device)) return 'Action ' + (i + 1) + ': a sensor cannot be an action target';
      const commands = sceneCommandsForDevice(device);
      if (commands.indexOf(action.command) === -1) return 'Action ' + (i + 1) + ': that command is not available';
      if (action.command === 'brightness') {
        if (!/^-?\d+$/.test(String(action.value).trim())) return 'Action ' + (i + 1) + ': brightness needs a whole number';
        const value = Number(action.value);
        if (value < 1 || value > 100) return 'Action ' + (i + 1) + ': brightness must be from 1 to 100';
      }
      if (action.command === 'color_temp') {
        if (!/^-?\d+$/.test(String(action.value).trim())) return 'Action ' + (i + 1) + ': color temp needs a whole number';
        const value = Number(action.value);
        const range = colorTempRange(device) || { min: 2000, max: 6500 };
        if (value < range.min || value > range.max) {
          return 'Action ' + (i + 1) + ': color temp must be from ' + range.min + ' to ' + range.max;
        }
      }
      if (action.command === 'color' && !/^#[0-9a-fA-F]{6}$/.test(String(action.value || '').trim())) {
        return 'Action ' + (i + 1) + ': color must be #RRGGBB';
      }
    }
    return '';
  }

  function showSceneError(message) {
    const el = document.getElementById('sceneFormError');
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.classList.remove('visible');
      return;
    }
    el.textContent = message;
    el.classList.add('visible');
  }

  function sceneValueControl(action, device, selected, index) {
    if (selected === 'color') {
      const hex = /^#[0-9a-fA-F]{6}$/.test(action.value) ? action.value : '#ffaa33';
      return `<input class="setting-input" data-field="value" type="color" value="${escapeHtml(hex)}" aria-label="Color for action ${index + 1}">`;
    }
    const needsValue = selected === 'brightness' || selected === 'color_temp';
    const bounds = selected === 'brightness'
      ? { min: 1, max: 100 }
      : (selected === 'color_temp' ? (colorTempRange(device) || { min: 2000, max: 6500 }) : null);
    const boundAttrs = bounds ? ` min="${bounds.min}" max="${bounds.max}" step="1"` : '';
    const placeholder = !needsValue
      ? 'Value'
      : (selected === 'color_temp' ? bounds.min + '–' + bounds.max + ' K' : '1–100');
    return `<input class="setting-input" data-field="value" type="number" inputmode="numeric" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(action.value)}" aria-label="Value for action ${index + 1}"${boundAttrs} ${needsValue ? '' : 'hidden'}>`;
  }

  function renderSceneEditor() {
    const el = document.getElementById('sceneEditor');
    if (!el) return;
    if (!sceneDraft) {
      el.hidden = true;
      el.innerHTML = '';
      delete el.dataset.key;
      return;
    }
    const key = String(sceneEditorKey);
    if (el.dataset.key === key && el.childElementCount) {
      el.hidden = false;
      return;
    }
    const draft = sceneDraft;
    const deviceOptions = sceneDevices().map(device =>
      `<option value="${escapeHtml(device.key)}">${escapeHtml(deviceOptionLabel(device))}</option>`
    ).join('');
    const actionRows = (draft.actions.length ? draft.actions : [{ device_key: '', command: 'on', value: '' }]).map((action, index) => {
      const device = findDeviceByKey(action.device_key);
      const commands = sceneCommandsForDevice(device);
      const selected = commands.indexOf(action.command) === -1 ? commands[0] : action.command;
      return `
        <div class="scene-action-row" data-action-row>
          <select class="setting-input" data-field="device" aria-label="Device for action ${index + 1}">
            <option value="">Choose a device</option>
            ${deviceOptions.replace('value="' + escapeHtml(action.device_key) + '"', 'value="' + escapeHtml(action.device_key) + '" selected')}
          </select>
          <select class="setting-input" data-field="command" aria-label="Command for action ${index + 1}">
            ${commands.map(command => `<option value="${command}"${command === selected ? ' selected' : ''}>${sceneCommandLabel(command)}</option>`).join('')}
          </select>
          ${sceneValueControl(action, device, selected, index)}
          <button type="button" class="btn-danger-quiet" data-remove-action>Remove</button>
        </div>`;
    }).join('');

    el.hidden = false;
    el.dataset.key = key;
    el.innerHTML = `
      <form class="scene-editor" id="sceneForm" autocomplete="off">
        <h3>${draft.id == null ? 'New scene' : 'Edit scene'}</h3>
        <div class="auth-field">
          <label for="sceneName">Name</label>
          <input id="sceneName" data-field="name" type="text" maxlength="100" required value="${escapeHtml(draft.name)}" placeholder="Movie night">
        </div>
        <div class="auth-field">
          <label for="sceneIcon">Icon</label>
          <input id="sceneIcon" data-field="icon" type="text" maxlength="8" value="${escapeHtml(draft.icon)}" placeholder="Optional">
        </div>
        <div class="auth-field">
          <span class="admin-field">Actions</span>
          <div id="sceneActionRows">${actionRows}</div>
          <button type="button" class="btn-sync-all" id="addSceneAction">Add action</button>
        </div>
        <div class="auth-error" id="sceneFormError" role="alert"></div>
        <div class="scene-editor-actions">
          <button type="submit" class="btn-admin-primary" id="saveSceneBtn">Save</button>
          <button type="button" class="btn-sync-all" id="cancelSceneBtn">Cancel</button>
        </div>
      </form>`;
    bindSceneEditor(el);
  }

  function syncSceneValueField(row) {
    const command = row.querySelector('[data-field="command"]').value;
    const current = row.querySelector('[data-field="value"]');
    const device = findDeviceByKey(row.querySelector('[data-field="device"]').value);
    const index = Array.prototype.indexOf.call(row.parentElement.querySelectorAll('[data-action-row]'), row);
    const wrap = document.createElement('div');
    wrap.innerHTML = sceneValueControl({ value: current ? current.value : '' }, device, command, index + 1);
    const next = wrap.firstElementChild;
    if (current && next) current.replaceWith(next);
  }

  function refreshSceneCommands(row) {
    const key = row.querySelector('[data-field="device"]').value;
    const device = findDeviceByKey(key);
    const select = row.querySelector('[data-field="command"]');
    const previous = select.value;
    const commands = sceneCommandsForDevice(device);
    select.innerHTML = commands.map(command => `<option value="${command}">${sceneCommandLabel(command)}</option>`).join('');
    select.value = commands.indexOf(previous) === -1 ? commands[0] : previous;
    syncSceneValueField(row);
  }

  function bindSceneEditor(root) {
    const form = root.querySelector('#sceneForm');
    if (!form) return;
    form.querySelectorAll('[data-action-row]').forEach(row => {
      row.querySelector('[data-field="device"]').addEventListener('change', () => refreshSceneCommands(row));
      row.querySelector('[data-field="command"]').addEventListener('change', () => syncSceneValueField(row));
      row.querySelector('[data-remove-action]').addEventListener('click', () => {
        if (form.querySelectorAll('[data-action-row]').length <= 1) {
          showSceneError('At least one action is required');
          return;
        }
        row.remove();
      });
    });
    form.querySelector('#addSceneAction').addEventListener('click', () => {
      if (form.querySelectorAll('[data-action-row]').length >= 20) {
        showSceneError('Too many actions (max 20)');
        return;
      }
      sceneDraft = readSceneDraft(form);
      sceneDraft.actions.push({ device_key: '', command: 'on', value: '' });
      sceneEditorKey += 1;
      renderSceneEditor();
    });
    form.querySelector('#cancelSceneBtn').addEventListener('click', () => {
      sceneDraft = null;
      renderScenesView();
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      saveSceneFromForm(form);
    });
  }

  function demoSceneFromBody(id, body) {
    return {
      id: id,
      name: body.name,
      icon: body.icon || '',
      emoji: body.icon || '',
      desc: '',
      actions: body.actions.map((action, index) => {
        const key = action.smart_device_id != null ? 'smart:' + action.smart_device_id : 'local:' + action.device_id;
        const device = findDeviceByKey(key);
        return Object.assign({
          position: index,
          device_name: device ? device.name : '',
          provider: device ? device.provider : null,
          value: action.value == null ? null : action.value,
        }, action);
      }),
      action_count: body.actions.length,
    };
  }

  async function saveSceneFromForm(form) {
    const draft = readSceneDraft(form);
    const problem = validateSceneDraft(draft);
    if (problem) {
      showSceneError(problem);
      return;
    }
    const body = sceneRequestBody(draft);
    if (guestMode) {
      if (draft.id == null) {
        demoSceneSeq += 1;
        state.scenes.push(demoSceneFromBody(demoSceneSeq, body));
      } else {
        const existing = state.scenes.find(item => String(item.id) === String(draft.id));
        if (existing) Object.assign(existing, demoSceneFromBody(existing.id, body));
      }
      sceneDraft = null;
      showToast('Saved in this demo. Nothing was sent to a server.', 'info');
      renderScenesView();
      renderScenesGrid();
      return;
    }
    setButtonLoading('saveSceneBtn', true);
    const path = draft.id == null ? '/scenes' : '/scenes/' + encodeURIComponent(draft.id);
    const result = await apiRequest(path, {
      method: draft.id == null ? 'POST' : 'PUT',
      body: JSON.stringify(body),
    });
    setButtonLoading('saveSceneBtn', false);
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      showSceneError(routeMissingMessage(result, "Scenes aren't available on the server yet."));
      return;
    }
    sceneDraft = null;
    showToast(draft.id == null ? 'Scene created' : 'Scene saved', 'success');
    await loadScenes();
  }

  async function deleteScene(id) {
    if (guestMode) {
      state.scenes = state.scenes.filter(item => String(item.id) !== String(id));
      if (sceneDraft && String(sceneDraft.id) === String(id)) sceneDraft = null;
      showToast('Deleted in this demo.', 'info');
      renderScenesView();
      renderScenesGrid();
      return;
    }
    const result = await apiRequest('/scenes/' + encodeURIComponent(id), { method: 'DELETE' });
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      showToast(routeMissingMessage(result, "Scenes aren't available on the server yet."), result.status === 404 ? 'info' : 'error');
      renderScenesView();
      return;
    }
    if (sceneDraft && String(sceneDraft.id) === String(id)) sceneDraft = null;
    showToast('Scene deleted', 'success');
    await loadScenes();
  }

  async function loadScenes() {
    if (guestMode) {
      scenesLoaded = true;
      renderScenesGrid();
      if (state.currentView === 'scenes') renderScenesView();
      return;
    }
    const result = await apiRequest('/scenes', { method: 'GET' });
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      scenesLoaded = true;
      scenesLoadError = routeMissingMessage(result, "Scenes aren't available on the server yet.");
      state.scenes = [];
      renderScenesGrid();
      if (state.currentView === 'scenes') renderScenesView();
      return;
    }
    scenesLoadError = '';
    state.scenes = (result.data && result.data.scenes) || [];
    scenesLoaded = true;
    renderScenesGrid();
    if (state.currentView === 'scenes') renderScenesView();
  }

  function openNewSceneEditor() {
    if (state.currentView !== 'scenes') window.location.hash = '#scenes';
    if (!state.devices.length) {
      showToast('Add or sync a device before creating a scene.', 'info');
    }
    sceneDraft = blankScene();
    const first = sceneDevices()[0];
    if (first) sceneDraft.actions[0].device_key = first.key;
    sceneEditorKey += 1;
    renderScenesView();
    const editor = document.getElementById('sceneEditor');
    if (editor) editor.scrollIntoView({ block: 'nearest' });
  }

  function openSceneEditor(id) {
    const scene = state.scenes.find(item => String(item.id) === String(id));
    if (!scene) return;
    sceneDraft = draftFromScene(scene);
    sceneEditorKey += 1;
    renderScenesView();
    const editor = document.getElementById('sceneEditor');
    if (editor) editor.scrollIntoView({ block: 'nearest' });
  }

  function initSceneUi() {
    const button = document.getElementById('newSceneBtn');
    if (!button || button.dataset.bound === '1') return;
    button.dataset.bound = '1';
    button.addEventListener('click', () => openNewSceneEditor());
  }

  // =============================================
  // AUTOMATIONS (server-backed; demo stays in this tab)
  // =============================================
  const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const WEEKDAY_LABELS = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
  let homeLocation = null;
  let automationDraft = null;
  let automationEditorKey = 0;
  let automationsLoaded = false;
  let demoAutomationSeq = 10;
  let scenesLoaded = false;
  let scenesLoadError = '';
  let sceneDraft = null;
  let sceneEditorKey = 0;
  let demoSceneSeq = 10;
  let pendingConfirm = null;
  let sceneActivateStatus = {};

  function demoAutomations() {
    const runs = [{
      id: 10,
      automation_id: 1,
      status: 'ok',
      error: null,
      occurrence: 'sun:America/Chicago:2026-12-04:sunset:0',
      source: 'schedule',
      started_at: '2026-12-05 00:12:01',
      finished_at: '2026-12-05 00:12:02',
    }];
    return [
      {
        id: 1,
        name: 'Sunset lights',
        enabled: true,
        trigger: { type: 'sun', event: 'sunset', offset_minutes: 0, days: WEEKDAYS.slice() },
        actions: [{ device_id: 1, smart_device_id: null, command: 'on', value: null, scene_id: null }],
        last_run: runs[0],
        _runs: runs.slice(),
      },
      {
        id: 2,
        name: 'Morning kitchen',
        enabled: true,
        trigger: { type: 'time', time: '07:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
        actions: [
          { device_id: 9, smart_device_id: null, command: 'on', value: null, scene_id: null },
          { device_id: 9, smart_device_id: null, command: 'brightness', value: 80, scene_id: null },
        ],
        last_run: null,
        _runs: [],
      },
      {
        id: 3,
        name: 'Weeknight dim',
        enabled: false,
        trigger: { type: 'time', time: '21:30', days: ['sun', 'mon', 'tue', 'wed', 'thu'] },
        actions: [{ device_id: 1, smart_device_id: null, command: 'brightness', value: 25, scene_id: null }],
        last_run: null,
        _runs: [],
      },
    ];
  }

  function browserTimeZone() {
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (zone) return zone;
    } catch (_) {
      // Intl can be missing in very old browsers.
    }
    return 'UTC';
  }

  function describeTrigger(trigger) {
    if (!trigger) return '';
    const days = (trigger.days || []).map(day => WEEKDAY_LABELS[day] || day).join(', ');
    if (trigger.type === 'sun') {
      const offset = Number(trigger.offset_minutes) || 0;
      const event = trigger.event === 'sunrise' ? 'Sunrise' : 'Sunset';
      const shift = offset === 0 ? '' : (offset > 0 ? ' +' + offset + ' min' : ' ' + offset + ' min');
      return event + shift + (days ? ' · ' + days : '');
    }
    return 'At ' + (trigger.time || '') + (days ? ' · ' + days : '');
  }

  function describeAction(action) {
    const key = action.smart_device_id != null ? 'smart:' + action.smart_device_id : 'local:' + action.device_id;
    const device = findDeviceByKey(key);
    const name = device ? device.name : (action.smart_device_id != null ? 'Smart device' : 'Device');
    let command = action.command || '';
    if (action.value != null && (command === 'brightness' || command === 'color_temp')) {
      command += ' ' + action.value + (command === 'brightness' ? '%' : 'K');
    }
    return name + ' · ' + command;
  }

  function commandsForDevice(device) {
    if (!device) return ['on', 'off', 'brightness', 'color_temp'];
    if (isSensorDevice(device)) return ['on'];
    if (device.provider === 'homeassistant') {
      const actions = haActions(device);
      const commands = [];
      if (actions.indexOf('turn_on') !== -1) commands.push('on');
      if (actions.indexOf('turn_off') !== -1) commands.push('off');
      if (actions.indexOf('set_brightness') !== -1) commands.push('brightness');
      if (actions.indexOf('set_color_temp') !== -1) commands.push('color_temp');
      if (actions.indexOf('toggle') !== -1) commands.push('toggle');
      return commands.length ? commands : ['on', 'off'];
    }
    const flags = capabilityFlags(device);
    if (flags) {
      const commands = [];
      if (flags.power !== false) {
        commands.push('on', 'off');
        if (device.provider === 'lifx') commands.push('toggle');
        if (device.source !== 'smart' && device.provider !== 'govee') commands.push('toggle');
      }
      if (flags.brightness) commands.push('brightness');
      if (flags.color_temp) commands.push('color_temp');
      return commands.length ? commands : ['on', 'off'];
    }
    if (device.source !== 'smart') return ['on', 'off', 'brightness', 'color_temp', 'toggle'];
    if (device.provider === 'govee') return ['on', 'off', 'brightness', 'color_temp'];
    if (device.provider === 'lifx') return ['on', 'off', 'brightness', 'color_temp', 'toggle'];
    return ['on', 'off', 'brightness', 'color_temp'];
  }

  function automationDevices() {
    return state.devices.filter(device => !isSensorDevice(device));
  }

  function actionBounds(device, command) {
    if (command === 'brightness') {
      return brightnessRange(device) || { min: device && device.provider === 'govee' ? 1 : 0, max: 100 };
    }
    if (command === 'color_temp') return colorTempRange(device);
    return null;
  }

  function deviceOptionLabel(device) {
    const source = device.provider
      ? providerLabel(device.provider)
      : (device.source === 'smart' ? 'Smart' : 'Local');
    return source + ' · ' + device.name;
  }

  function automationIcon(auto) {
    if (auto.trigger && auto.trigger.type === 'sun') return icons.sunset;
    return icons.clock;
  }

  function blankAutomation() {
    return {
      id: null,
      name: '',
      enabled: true,
      trigger: { type: 'time', time: '19:00', days: WEEKDAYS.slice() },
      actions: [{ device_key: '', command: 'on', value: '' }],
    };
  }

  function draftFromAutomation(auto) {
    const trigger = Object.assign({ days: WEEKDAYS.slice() }, auto.trigger || {});
    return {
      id: auto.id,
      name: auto.name || '',
      enabled: !!auto.enabled,
      trigger: trigger,
      actions: (auto.actions || []).map(action => ({
        device_key: action.smart_device_id != null ? 'smart:' + action.smart_device_id : 'local:' + action.device_id,
        command: action.command || 'on',
        value: action.value == null ? '' : String(action.value),
      })),
    };
  }

  function readAutomationDraft(form) {
    const name = form.querySelector('[data-field="name"]').value;
    const enabled = form.querySelector('[data-field="enabled"]').checked;
    const type = form.querySelector('[data-field="trigger-type"]').value;
    const days = [];
    form.querySelectorAll('[data-day].on').forEach(btn => days.push(btn.dataset.day));
    const ordered = WEEKDAYS.filter(day => days.indexOf(day) !== -1);
    const trigger = { type: type, days: ordered };
    if (type === 'sun') {
      trigger.event = form.querySelector('[data-field="event"]').value;
      const offset = form.querySelector('[data-field="offset"]').value.trim();
      trigger.offset_minutes = offset === '' ? 0 : Number(offset);
    } else {
      trigger.time = (form.querySelector('[data-field="time"]').value || '').slice(0, 5);
    }
    const actions = [];
    form.querySelectorAll('[data-action-row]').forEach(row => {
      actions.push({
        device_key: row.querySelector('[data-field="device"]').value,
        command: row.querySelector('[data-field="command"]').value,
        value: row.querySelector('[data-field="value"]').value,
      });
    });
    return { id: automationDraft ? automationDraft.id : null, name: name, enabled: enabled, trigger: trigger, actions: actions };
  }

  function automationRequestBody(draft) {
    const actions = draft.actions.map(action => {
      const device = findDeviceByKey(action.device_key);
      const body = { command: action.command };
      if (device && device.source === 'smart') body.smart_device_id = device.id;
      else if (device) body.device_id = device.id;
      else if (String(action.device_key).indexOf('smart:') === 0) body.smart_device_id = Number(action.device_key.slice(6));
      else body.device_id = Number(String(action.device_key).replace('local:', ''));
      if (action.command === 'brightness' || action.command === 'color_temp') {
        body.value = Number(action.value);
      }
      return body;
    });
    const trigger = { type: draft.trigger.type, days: draft.trigger.days };
    if (draft.trigger.type === 'sun') {
      trigger.event = draft.trigger.event;
      trigger.offset_minutes = Number(draft.trigger.offset_minutes) || 0;
    } else {
      trigger.time = draft.trigger.time;
    }
    return {
      name: String(draft.name || '').trim(),
      enabled: !!draft.enabled,
      trigger: trigger,
      actions: actions,
    };
  }

  function validateAutomationDraft(draft) {
    if (!String(draft.name || '').trim()) return 'Name is required';
    if (String(draft.name).trim().length > 100) return 'Name too long (max 100 chars)';
    if (!draft.trigger.days.length) return 'Pick at least one day';
    if (draft.trigger.type === 'time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.trigger.time || '')) {
      return 'time must be HH:MM in 24-hour form';
    }
    if (draft.trigger.type === 'sun' && draft.trigger.event !== 'sunrise' && draft.trigger.event !== 'sunset') {
      return "event must be 'sunrise' or 'sunset'";
    }
    if (draft.trigger.type === 'sun') {
      const offset = Number(draft.trigger.offset_minutes);
      if (!Number.isInteger(offset) || offset < -720 || offset > 720) {
        return 'offset_minutes must be an integer from -720 to 720';
      }
    }
    if (!draft.actions.length) return 'At least one action is required';
    if (draft.actions.length > 20) return 'Too many actions (max 20)';
    for (let i = 0; i < draft.actions.length; i++) {
      const action = draft.actions[i];
      if (!action.device_key || !findDeviceByKey(action.device_key)) return 'action ' + (i + 1) + ': pick a device';
      if (action.command === 'brightness' || action.command === 'color_temp') {
        if (!/^-?\d+$/.test(String(action.value).trim())) {
          return 'action ' + (i + 1) + ': ' + action.command + ' needs a whole number';
        }
      }
      const device = findDeviceByKey(action.device_key);
      if (isSensorDevice(device)) return 'action ' + (i + 1) + ': a sensor cannot be an action target';
      if (action.command === 'brightness') {
        const value = Number(action.value);
        const range = actionBounds(device, 'brightness');
        if (value < range.min || value > range.max) {
          return 'action ' + (i + 1) + ': brightness must be an integer from ' + range.min + ' to ' + range.max;
        }
      }
      if (action.command === 'color_temp') {
        const value = Number(action.value);
        const range = actionBounds(device, 'color_temp');
        if (range && (value < range.min || value > range.max)) {
          return 'action ' + (i + 1) + ': color temperature must be an integer from ' + range.min + ' to ' + range.max;
        }
      }
    }
    return '';
  }

  function showAutomationError(message) {
    const el = document.getElementById('automationFormError');
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.classList.remove('visible');
      return;
    }
    el.textContent = message;
    el.classList.add('visible');
  }

  function renderAutomationEditor() {
    const el = document.getElementById('automationEditor');
    if (!el) return;
    if (!automationDraft) {
      el.hidden = true;
      el.innerHTML = '';
      delete el.dataset.key;
      return;
    }
    const key = String(automationEditorKey);
    if (el.dataset.key === key && el.childElementCount) {
      el.hidden = false;
      return;
    }
    const draft = automationDraft;
    const trigger = draft.trigger || { type: 'time', time: '19:00', days: WEEKDAYS.slice() };
    const deviceOptions = automationDevices().map(device =>
      `<option value="${escapeHtml(device.key)}">${escapeHtml(deviceOptionLabel(device))}</option>`
    ).join('');
    const actionRows = (draft.actions.length ? draft.actions : [{ device_key: '', command: 'on', value: '' }]).map((action, index) => {
      const device = findDeviceByKey(action.device_key);
      const commands = commandsForDevice(device);
      const selected = commands.indexOf(action.command) === -1 ? commands[0] : action.command;
      const needsValue = selected === 'brightness' || selected === 'color_temp';
      const bounds = actionBounds(device, selected);
      const boundAttrs = bounds ? ` min="${bounds.min}" max="${bounds.max}" step="1"` : '';
      const placeholder = !needsValue
        ? 'Value'
        : (selected === 'color_temp'
          ? (bounds ? bounds.min + '–' + bounds.max + ' K' : 'Kelvin')
          : (bounds ? bounds.min + '–' + bounds.max : '0–100'));
      return `
        <div class="automation-action-row" data-action-row>
          <select class="setting-input" data-field="device" aria-label="Device for action ${index + 1}">
            <option value="">Choose a device</option>
            ${deviceOptions.replace('value="' + escapeHtml(action.device_key) + '"', 'value="' + escapeHtml(action.device_key) + '" selected')}
          </select>
          <select class="setting-input" data-field="command" aria-label="Command for action ${index + 1}">
            ${commands.map(command => `<option value="${command}"${command === selected ? ' selected' : ''}>${command}</option>`).join('')}
          </select>
          <input class="setting-input" data-field="value" type="number" inputmode="numeric" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(action.value)}" aria-label="Value for action ${index + 1}"${boundAttrs} ${needsValue ? '' : 'hidden'}>
          <button type="button" class="btn-danger-quiet" data-remove-action>Remove</button>
        </div>`;
    }).join('');

    el.hidden = false;
    el.dataset.key = key;
    el.innerHTML = `
      <form class="automation-editor" id="automationForm" autocomplete="off">
        <h3>${draft.id == null ? 'New automation' : 'Edit automation'}</h3>
        <div class="auth-field">
          <label for="automationName">Name</label>
          <input id="automationName" data-field="name" type="text" maxlength="100" required value="${escapeHtml(draft.name)}" placeholder="Evening lights">
        </div>
        <label class="automation-check">
          <input data-field="enabled" type="checkbox" ${draft.enabled ? 'checked' : ''}>
          Enabled
        </label>
        <div class="auth-field">
          <label for="automationTrigger">Trigger</label>
          <select id="automationTrigger" data-field="trigger-type">
            <option value="time"${trigger.type !== 'sun' ? ' selected' : ''}>Clock time</option>
            <option value="sun"${trigger.type === 'sun' ? ' selected' : ''}${sunTriggersAllowed() ? '' : ' disabled'}>Sunrise or sunset</option>
          </select>
          <p class="automation-summary" data-sun-blocked ${sunTriggersAllowed() ? 'hidden' : ''}>Sunrise and sunset need a saved latitude, longitude, and time zone. <a href="#settings">Set it in Settings</a></p>
        </div>
        <div class="trigger-fields" data-time-fields ${trigger.type === 'sun' ? 'hidden' : ''}>
          <input data-field="time" type="time" value="${escapeHtml(trigger.time || '19:00')}" aria-label="Time">
        </div>
        <div class="trigger-fields" data-sun-fields ${trigger.type === 'sun' ? '' : 'hidden'}>
          <select data-field="event" aria-label="Sun event">
            <option value="sunrise"${trigger.event === 'sunrise' ? ' selected' : ''}>Sunrise</option>
            <option value="sunset"${trigger.event !== 'sunrise' ? ' selected' : ''}>Sunset</option>
          </select>
          <input data-field="offset" type="number" inputmode="numeric" min="-720" max="720" step="1" value="${escapeHtml(trigger.offset_minutes == null ? 0 : trigger.offset_minutes)}" aria-label="Offset in minutes">
        </div>
        <div class="auth-field">
          <span class="admin-field">Days</span>
          <div class="weekday-picker" role="group" aria-label="Days">
            ${WEEKDAYS.map(day => {
              const on = (trigger.days || []).indexOf(day) !== -1;
              return `<button type="button" class="weekday-btn${on ? ' on' : ''}" data-day="${day}" aria-pressed="${on ? 'true' : 'false'}">${WEEKDAY_LABELS[day]}</button>`;
            }).join('')}
          </div>
        </div>
        <div class="auth-field">
          <span class="admin-field">Actions</span>
          <div id="automationActionRows">${actionRows}</div>
          <button type="button" class="btn-sync-all" id="addAutomationAction">Add action</button>
        </div>
        <div class="auth-error" id="automationFormError" role="alert"></div>
        <div class="automation-editor-actions">
          <button type="submit" class="btn-admin-primary" id="saveAutomationBtn">Save</button>
          <button type="button" class="btn-sync-all" id="cancelAutomationBtn">Cancel</button>
        </div>
      </form>`;
    bindAutomationEditor(el);
  }

  function syncActionValueField(row) {
    const command = row.querySelector('[data-field="command"]').value;
    const value = row.querySelector('[data-field="value"]');
    const device = findDeviceByKey(row.querySelector('[data-field="device"]').value);
    const needs = command === 'brightness' || command === 'color_temp';
    value.hidden = !needs;
    const bounds = actionBounds(device, command);
    if (bounds) {
      value.min = String(bounds.min);
      value.max = String(bounds.max);
      value.step = '1';
      value.placeholder = command === 'color_temp'
        ? bounds.min + '–' + bounds.max + ' K'
        : bounds.min + '–' + bounds.max;
    } else {
      value.removeAttribute('min');
      value.removeAttribute('max');
      value.placeholder = command === 'color_temp' ? 'Kelvin' : '0–100';
    }
  }

  function refreshActionCommands(row) {
    const key = row.querySelector('[data-field="device"]').value;
    const device = findDeviceByKey(key);
    const select = row.querySelector('[data-field="command"]');
    const previous = select.value;
    const commands = commandsForDevice(device);
    select.innerHTML = commands.map(command => `<option value="${command}">${command}</option>`).join('');
    select.value = commands.indexOf(previous) === -1 ? commands[0] : previous;
    syncActionValueField(row);
  }

  function bindAutomationEditor(root) {
    const form = root.querySelector('#automationForm');
    if (!form) return;
    form.querySelectorAll('[data-day]').forEach(btn => {
      btn.addEventListener('click', () => {
        const on = !btn.classList.contains('on');
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    });
    const typeSelect = form.querySelector('[data-field="trigger-type"]');
    typeSelect.addEventListener('change', () => {
      if (typeSelect.value === 'sun' && !sunTriggersAllowed()) {
        typeSelect.value = 'time';
        showAutomationError('Save a home location in Settings before using sunrise or sunset.');
      }
      const sun = typeSelect.value === 'sun';
      form.querySelector('[data-time-fields]').hidden = sun;
      form.querySelector('[data-sun-fields]').hidden = !sun;
    });
    form.querySelectorAll('[data-action-row]').forEach(row => {
      row.querySelector('[data-field="device"]').addEventListener('change', () => refreshActionCommands(row));
      row.querySelector('[data-field="command"]').addEventListener('change', () => syncActionValueField(row));
      const remove = row.querySelector('[data-remove-action]');
      remove.addEventListener('click', () => {
        if (form.querySelectorAll('[data-action-row]').length <= 1) {
          showAutomationError('At least one action is required');
          return;
        }
        row.remove();
      });
    });
    const addBtn = form.querySelector('#addAutomationAction');
    addBtn.addEventListener('click', () => {
      if (form.querySelectorAll('[data-action-row]').length >= 20) {
        showAutomationError('Too many actions (max 20)');
        return;
      }
      automationDraft = readAutomationDraft(form);
      automationDraft.actions.push({ device_key: '', command: 'on', value: '' });
      automationEditorKey += 1;
      renderAutomationEditor();
    });
    form.querySelector('#cancelAutomationBtn').addEventListener('click', () => {
      automationDraft = null;
      renderAutomationsView();
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      saveAutomationFromForm(form);
    });
  }

  async function saveAutomationFromForm(form) {
    const draft = readAutomationDraft(form);
    if (draft.trigger.type === 'sun' && !sunTriggersAllowed()) {
      showAutomationError('Save a home location in Settings before using sunrise or sunset.');
      return;
    }
    const problem = validateAutomationDraft(draft);
    if (problem) {
      showAutomationError(problem);
      return;
    }
    const body = automationRequestBody(draft);
    if (guestMode) {
      if (draft.id == null) {
        demoAutomationSeq += 1;
        state.automations.push({
          id: demoAutomationSeq,
          name: body.name,
          enabled: body.enabled,
          trigger: body.trigger,
          actions: body.actions.map(action => Object.assign({ scene_id: null, value: null }, action)),
          last_run: null,
          _runs: [],
        });
      } else {
        const existing = state.automations.find(item => item.id === draft.id);
        if (existing) {
          existing.name = body.name;
          existing.enabled = body.enabled;
          existing.trigger = body.trigger;
          existing.actions = body.actions.map(action => Object.assign({ scene_id: null, value: null }, action));
        }
      }
      automationDraft = null;
      showToast('Saved in this demo. Nothing was sent to a server.', 'info');
      renderAutomationsView();
      return;
    }
    setButtonLoading('saveAutomationBtn', true);
    const path = draft.id == null ? '/automations' : '/automations/' + encodeURIComponent(draft.id);
    const result = await apiRequest(path, {
      method: draft.id == null ? 'POST' : 'PUT',
      body: JSON.stringify(body),
    });
    setButtonLoading('saveAutomationBtn', false);
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      showAutomationError(result.error || 'Could not save that automation.');
      return;
    }
    automationDraft = null;
    showToast(draft.id == null ? 'Automation created' : 'Automation saved', 'success');
    await loadAutomations();
  }

  function renderAutomationList() {
    const container = document.getElementById('automationList');
    if (!container) return;
    if (!state.automations.length) {
      container.innerHTML = '<p class="home-inline-note">No automations yet.</p>';
      return;
    }
    container.innerHTML = state.automations.map(auto => {
      const actions = (auto.actions || []).map(describeAction).join('<br>');
      const last = auto.last_run
        ? `<div class="automation-summary">Last run · ${escapeHtml(runStatusLabel(auto.last_run.status))}${auto.last_run.finished_at ? ' · ' + escapeHtml(formatWhen(auto.last_run.finished_at)) : ''}</div>`
        : '<div class="automation-summary">No runs yet</div>';
      return `
        <article class="automation-card" data-edit-automation-card="${escapeHtml(auto.id)}">
          <div class="automation-card-main">
            <div class="automation-icon">${automationIcon(auto)}</div>
            <div class="automation-info">
              <div class="automation-name">${escapeHtml(auto.name)}</div>
              <div class="automation-trigger">${escapeHtml(describeTrigger(auto.trigger))}</div>
            </div>
            <div class="toggle-switch${auto.enabled ? ' on' : ''}" data-automation="${escapeHtml(auto.id)}" role="switch" aria-checked="${auto.enabled ? 'true' : 'false'}" aria-label="Enable ${escapeHtml(auto.name)}" tabindex="0"></div>
          </div>
          <div class="automation-summary">${actions}</div>
          ${last}
          <div class="automation-card-buttons">
            <button type="button" class="btn-sync-all" data-edit-automation="${escapeHtml(auto.id)}">Edit</button>
            <button type="button" class="btn-sync-all" data-run-automation="${escapeHtml(auto.id)}">Run now</button>
            <button type="button" class="btn-sync-all" data-history-automation="${escapeHtml(auto.id)}" aria-expanded="false">History</button>
            ${isPendingConfirm('automation', auto.id)
              ? inlineConfirmHtml('automation', auto.id)
              : `<button type="button" class="btn-danger-quiet" data-delete-automation="${escapeHtml(auto.id)}">Delete</button>`}
          </div>
          <div class="automation-history" data-history-panel="${escapeHtml(auto.id)}" hidden></div>
        </article>`;
    }).join('');

    container.querySelectorAll('.toggle-switch[data-automation]').forEach(toggle => {
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const auto = state.automations.find(item => String(item.id) === toggle.dataset.automation);
        if (auto) setAutomationEnabled(auto, !auto.enabled);
      });
      toggle.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle.click();
        }
      });
    });
    container.querySelectorAll('[data-edit-automation]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openAutomationEditor(btn.dataset.editAutomation);
      });
    });
    container.querySelectorAll('.automation-card[data-edit-automation-card]').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button, a, input, select, textarea, label, .toggle-switch, .automation-history')) return;
        openAutomationEditor(card.dataset.editAutomationCard);
      });
    });
    container.querySelectorAll('[data-run-automation]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        runAutomationNow(btn.dataset.runAutomation);
      });
    });
    container.querySelectorAll('[data-delete-automation]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        requestInlineConfirm('automation', btn.dataset.deleteAutomation);
      });
    });
    bindInlineConfirms(container, (kind, id) => {
      if (kind === 'automation') deleteAutomation(id);
    });
    container.querySelectorAll('[data-history-automation]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleAutomationHistory(btn);
      });
    });
  }

  function openAutomationEditor(id) {
    const auto = state.automations.find(item => String(item.id) === String(id));
    if (!auto) return;
    automationDraft = draftFromAutomation(auto);
    automationEditorKey += 1;
    renderAutomationEditor();
    const editor = document.getElementById('automationEditor');
    if (editor) editor.scrollIntoView({ block: 'nearest' });
  }

  function runStatusLabel(status) {
    if (status === 'ok') return 'Succeeded';
    if (status === 'partial') return 'Partly failed';
    if (status === 'error') return 'Failed';
    if (status === 'running') return 'Running';
    return status || 'Unknown';
  }

  function renderRunHistory(panel, runs) {
    if (!runs.length) {
      panel.innerHTML = '<p class="automation-summary">No runs yet.</p>';
      return;
    }
    panel.innerHTML = runs.map(run => `
      <div class="run-line">
        <span>${escapeHtml(runStatusLabel(run.status))} · ${escapeHtml(run.source || '')}</span>
        <span>${escapeHtml(formatWhen(run.finished_at || run.started_at))}</span>
        ${run.error ? `<span class="run-error">${escapeHtml(run.error)}</span>` : ''}
      </div>`).join('');
  }

  async function toggleAutomationHistory(btn) {
    const id = btn.dataset.historyAutomation;
    const panel = document.querySelector('[data-history-panel="' + id + '"]');
    if (!panel) return;
    const open = panel.hidden;
    document.querySelectorAll('[data-history-panel]').forEach(el => { el.hidden = true; });
    document.querySelectorAll('[data-history-automation]').forEach(el => el.setAttribute('aria-expanded', 'false'));
    if (!open) return;
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    panel.innerHTML = skeletonHistoryRows();
    panel.setAttribute('aria-busy', 'true');
    if (guestMode) {
      const auto = state.automations.find(item => String(item.id) === String(id));
      const runs = auto && auto._runs ? auto._runs : (auto && auto.last_run ? [auto.last_run] : []);
      renderRunHistory(panel, runs);
      panel.removeAttribute('aria-busy');
      return;
    }
    const result = await apiRequest('/automations/' + encodeURIComponent(id) + '/runs', { method: 'GET' });
    if (guestMode) return;
    panel.removeAttribute('aria-busy');
    if (!result.ok) {
      panel.innerHTML = '<p class="automation-summary">' + escapeHtml(result.error || 'Could not load history.') + '</p>';
      return;
    }
    renderRunHistory(panel, (result.data && result.data.runs) || []);
  }

  async function setAutomationEnabled(auto, enabled) {
    if (guestMode) {
      auto.enabled = enabled;
      renderAutomationList();
      return;
    }
    const body = automationRequestBody(draftFromAutomation(auto));
    body.enabled = enabled;
    const result = await apiRequest('/automations/' + encodeURIComponent(auto.id), {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      showToast(result.error || 'Could not update that automation.', 'error');
      renderAutomationList();
      return;
    }
    if (result.data && result.data.automation) {
      const index = state.automations.findIndex(item => item.id === auto.id);
      if (index !== -1) state.automations[index] = result.data.automation;
    } else {
      auto.enabled = enabled;
    }
    renderAutomationList();
  }

  async function deleteAutomation(id) {
    if (guestMode) {
      state.automations = state.automations.filter(item => String(item.id) !== String(id));
      if (automationDraft && String(automationDraft.id) === String(id)) automationDraft = null;
      showToast('Deleted in this demo.', 'info');
      renderAutomationsView();
      return;
    }
    const result = await apiRequest('/automations/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!result.ok) {
      showToast(result.error || 'Could not delete that automation.', 'error');
      return;
    }
    if (automationDraft && String(automationDraft.id) === String(id)) automationDraft = null;
    showToast('Automation deleted', 'success');
    await loadAutomations();
  }

  async function runAutomationNow(id) {
    if (guestMode) {
      const auto = state.automations.find(item => String(item.id) === String(id));
      if (!auto) return;
      const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
      const run = {
        id: Date.now(),
        automation_id: auto.id,
        status: 'ok',
        error: null,
        occurrence: 'manual:demo',
        source: 'manual',
        started_at: stamp,
        finished_at: stamp,
      };
      auto.last_run = run;
      auto._runs = [run].concat(auto._runs || []);
      showToast('Ran in this demo. No devices were changed on a server.', 'info');
      renderAutomationList();
      return;
    }
    const result = await apiRequest('/automations/' + encodeURIComponent(id) + '/run', { method: 'POST' });
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      showToast(result.error || 'Could not run that automation.', 'error');
      return;
    }
    const run = result.data && result.data.run;
    const status = run ? run.status : 'ok';
    if (status === 'ok') showToast('Automation ran', 'success');
    else if (status === 'partial') showToast(run.error || 'Some actions failed', 'info');
    else showToast((run && run.error) || 'The run failed', 'error');
    await loadAutomations();
  }

  function locationIsSaved() {
    if (!homeLocation || !homeLocation.timezone) return false;
    const latitude = Number(homeLocation.latitude);
    const longitude = Number(homeLocation.longitude);
    return Number.isFinite(latitude) && Number.isFinite(longitude);
  }

  function sunTriggersAllowed() {
    return locationIsSaved();
  }

  function renderAutomationNote() {
    const note = document.getElementById('automationLocationNote');
    if (!note) return;
    note.hidden = false;
    if (guestMode) {
      const zone = locationIsSaved() ? homeLocation.timezone : 'America/Chicago';
      note.innerHTML = 'Times are in ' + escapeHtml(zone) + '.';
      return;
    }
    if (locationIsSaved()) {
      note.innerHTML = 'Times are in ' + escapeHtml(homeLocation.timezone) + '.';
      return;
    }
    note.innerHTML = 'Set a location in <a href="#settings">Settings</a> for sunrise and sunset.';
  }

  async function loadAutomations() {
    if (guestMode) {
      renderAutomationsView();
      return;
    }
    const container = document.getElementById('automationList');
    if (container && !automationsLoaded) {
      container.innerHTML = skeletonAutomationCards(3);
      container.setAttribute('aria-busy', 'true');
    }
    const locationResult = await apiRequest('/me/location', { method: 'GET' });
    if (guestMode) return;
    if (locationResult.status === 401) {
      await expireSession();
      return;
    }
    homeLocation = locationResult.ok && locationResult.data ? locationResult.data.location : homeLocation;
    const result = await apiRequest('/automations', { method: 'GET' });
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      if (container) {
        container.removeAttribute('aria-busy');
        container.innerHTML = '<p class="home-inline-note">' + escapeHtml(result.error || 'Could not load automations.') + '</p>';
      }
      renderAutomationNote();
      return;
    }
    state.automations = (result.data && result.data.automations) || [];
    automationsLoaded = true;
    renderAutomationsView();
  }

  function renderAutomationsView() {
    renderAutomationNote();
    renderAutomationEditor();
    if (!guestMode && !automationsLoaded) {
      const container = document.getElementById('automationList');
      if (container) {
        container.innerHTML = skeletonAutomationCards(3);
        container.setAttribute('aria-busy', 'true');
      }
      return;
    }
    const container = document.getElementById('automationList');
    if (container) container.removeAttribute('aria-busy');
    renderAutomationList();
  }

  function initAutomationUi() {
    const button = document.getElementById('newAutomationBtn');
    if (!button || button.dataset.bound === '1') return;
    button.dataset.bound = '1';
    button.addEventListener('click', () => {
      if (!state.devices.length) {
        showToast('Add or sync a device before creating an automation.', 'info');
      }
      automationDraft = blankAutomation();
      const first = automationDevices()[0];
      if (first) automationDraft.actions[0].device_key = first.key;
      automationEditorKey += 1;
      renderAutomationEditor();
    });
  }

  // =============================================
  // RENDER: ENERGY VIEW
  // =============================================
  const CHART_JS_SRC = 'https://cdn.jsdelivr.net/npm/chart.js@4.6.2/dist/chart.umd.min.js';
  // sha384 of the jsDelivr chart.umd.min.js file for Chart.js 4.6.2.
  const CHART_JS_INTEGRITY = 'sha384-wFIO1nJgUOP2XDesMi2Xqyej8+jLnzOfBrJbdvz7Pp+UI88xOiL08fKFupi2KqR0';
  let energyChartInstance = null;
  let chartJsLoader = null;

  function loadChartJs() {
    if (typeof Chart !== 'undefined') return Promise.resolve(true);
    if (chartJsLoader) return chartJsLoader;

    chartJsLoader = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = CHART_JS_SRC;
      script.integrity = CHART_JS_INTEGRITY;
      script.crossOrigin = 'anonymous';
      script.async = true;
      script.onload = () => {
        if (typeof Chart === 'undefined') {
          chartJsLoader = null;
          script.remove();
          resolve(false);
          return;
        }
        resolve(true);
      };
      script.onerror = () => {
        chartJsLoader = null;
        script.remove();
        resolve(false);
      };
      document.head.appendChild(script);
    }).catch(() => {
      chartJsLoader = null;
      return false;
    });

    return chartJsLoader;
  }

  function renderEnergyView() {
    renderEnergyBreakdown();
    attachChartTabs();
    loadChartJs().then((loaded) => {
      if (!loaded) return;
      if (state.currentView === 'energy') renderEnergyChart();
    }).catch(() => {});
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

  const HA_HELP =
    'Create a long-lived access token in Home Assistant: open your profile (bottom of the sidebar), go to Security, and under Long-lived access tokens choose Create token. Copy it then — it is shown once. Use a Nabu Casa remote URL (https://<id>.ui.nabu.casa) or another public HTTPS address. Local IPs and http:// links are refused.';

  function defaultSmartProviders() {
    return [
      { id: 'govee', name: 'Govee', description: 'Smart LED lights, strips, and home devices', key_label: 'Govee API Key', key_hint: 'developer.govee.com', connected: false },
      { id: 'lifx', name: 'LIFX', description: 'Smart WiFi light bulbs and strips', key_label: 'LIFX Personal Access Token', key_hint: 'cloud.lifx.com/settings', connected: false },
      { id: 'homeassistant', name: 'Home Assistant', description: 'Entities from a Home Assistant instance reached over public HTTPS', key_label: 'Long-lived access token', key_hint: HA_HELP, connected: false },
    ];
  }

  async function loadSmartProviders() {
    if (integrationsNeedAccount()) {
      smartProviders = defaultSmartProviders();
      return smartProviders;
    }
    const result = await apiRequest('/smart/providers', { method: 'GET' });
    if (result.ok && result.data && result.data.providers) {
      smartProviders = result.data.providers.slice();
      if (!smartProviders.some(provider => provider.id === 'homeassistant')) {
        const homeAssistant = defaultSmartProviders().find(provider => provider.id === 'homeassistant');
        if (homeAssistant) smartProviders.push(homeAssistant);
      }
    } else {
      smartProviders = defaultSmartProviders();
    }
    return smartProviders;
  }

  async function connectProvider(provider, apiKey, extra) {
    if (integrationsNeedAccount()) return offlineResult(DEMO_INTEGRATION_MESSAGE);
    const body = { provider: provider, api_key: apiKey };
    if (extra && extra.base_url) body.base_url = extra.base_url;
    return apiRequest('/smart/connect', {
      method: 'POST',
      body: JSON.stringify(body),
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

  function confirmKey(kind, id) {
    return kind + ':' + String(id);
  }

  function isPendingConfirm(kind, id) {
    return !!(pendingConfirm && pendingConfirm.kind === kind && String(pendingConfirm.id) === String(id));
  }

  function inlineConfirmHtml(kind, id) {
    return `<span class="inline-confirm" data-confirm-kind="${escapeHtml(kind)}" data-confirm-id="${escapeHtml(id)}">
      <button type="button" class="btn-danger" data-confirm-yes>Confirm</button>
      <button type="button" class="btn-sync-all" data-confirm-no>Cancel</button>
    </span>`;
  }

  function requestInlineConfirm(kind, id) {
    pendingConfirm = { kind: kind, id: id };
    refreshConfirmSurface(kind);
  }

  function clearInlineConfirm() {
    const kind = pendingConfirm ? pendingConfirm.kind : '';
    pendingConfirm = null;
    if (kind) refreshConfirmSurface(kind);
  }

  function refreshConfirmSurface(kind) {
    if (kind === 'automation') renderAutomationList();
    else if (kind === 'scene') {
      renderScenesGrid();
      renderScenesView();
    } else if (kind === 'disconnect') renderSmartProvidersGrid();
    else if (kind === 'invite' || kind === 'user') loadAdminLists();
    else if (kind === 'account') renderDeleteAccountConfirm();
  }

  function bindInlineConfirms(root, onConfirm) {
    if (!root) return;
    root.querySelectorAll('[data-confirm-yes]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const wrap = btn.closest('[data-confirm-kind]');
        if (!wrap) return;
        const kind = wrap.getAttribute('data-confirm-kind');
        const id = wrap.getAttribute('data-confirm-id');
        pendingConfirm = null;
        onConfirm(kind, id);
      });
    });
    root.querySelectorAll('[data-confirm-no]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        clearInlineConfirm();
      });
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !pendingConfirm) return;
    e.preventDefault();
    clearInlineConfirm();
  });

  // =============================================
  // RENDER: SETTINGS VIEW (Smart Integrations)
  // =============================================
  function updateIntegrationCopy() {
    const note = document.getElementById('guestIntegrationNote');
    if (note) note.hidden = !integrationsNeedAccount();
  }

  function haHelpDetailsHtml() {
    return `<details class="ha-help-details"><summary>How to get a token</summary><p class="ha-help">${escapeHtml(HA_HELP)}</p></details>`;
  }

  async function renderSettingsView() {
    updateIntegrationCopy();
    try {
      await loadLocationForm();
      await loadSmartProviders();
    } catch (e) {
      smartProviders = defaultSmartProviders();
    }
    renderSmartProvidersGrid();
    initSmartConnectModal();
    initSyncAllButton();
  }

  function renderHomeAssistantCard(provider, demo) {
    const connected = !!provider.connected;
    const haDevices = state.devices.filter(device => device.provider === 'homeassistant');
    const deviceList = connected && haDevices.length
      ? `<div class="ha-device-list">${haDevices.map(device => `<div>${escapeHtml(device.name)} · ${escapeHtml(device.type)}</div>`).join('')}<a href="#devices">Open devices</a></div>`
      : (connected ? '<p class="ha-help">Connected. No Home Assistant devices yet.</p>' : '');
    const form = connected
      ? `<div class="ha-form-actions">
           ${isPendingConfirm('disconnect', 'homeassistant')
             ? inlineConfirmHtml('disconnect', 'homeassistant')
             : '<button type="button" class="btn-connect-provider disconnect" data-provider-action="disconnect" data-provider="homeassistant">Disconnect</button>'}
         </div>`
      : `<form id="haConnectForm" class="ha-connect-form" autocomplete="off">
           <label class="admin-field" for="haBaseUrl">Public HTTPS URL</label>
           <input class="setting-input" id="haBaseUrl" type="url" inputmode="url" placeholder="https://abcd1234.ui.nabu.casa" autocomplete="off" ${demo ? 'disabled' : ''}>
           <label class="admin-field" for="haToken">Long-lived access token</label>
           <input class="setting-input" id="haToken" type="password" placeholder="Paste the token" autocomplete="off" minlength="20" ${demo ? 'disabled' : ''}>
           <div class="auth-status-slot"><div class="auth-error" id="haConnectError" role="alert"></div></div>
           <div class="ha-form-actions">
             <button type="submit" class="btn-admin-primary" id="haConnectBtn">${demo ? 'Needs account' : 'Connect'}</button>
           </div>
         </form>`;
    return `
      <div class="smart-provider-card homeassistant${connected ? ' connected' : ''}">
        <div class="smart-provider-header">
          <div class="smart-provider-logo homeassistant">H</div>
          <div class="smart-provider-info">
            <div class="smart-provider-name">${escapeHtml(provider.name || 'Home Assistant')}</div>
            <div class="smart-provider-desc">${escapeHtml(provider.description || '')}</div>
          </div>
        </div>
        ${connected ? '' : haHelpDetailsHtml()}
        <div class="smart-provider-status"><span class="status-indicator${connected ? ' connected' : ''}"></span> ${connected ? 'Connected' : 'Not connected'}${provider.last_sync ? ' · Last synced: ' + escapeHtml(formatRelativeTime(provider.last_sync)) : ''}</div>
        ${deviceList}
        ${form}
      </div>`;
  }

  function renderSmartProvidersGrid() {
    const container = document.getElementById('smartProvidersGrid');
    if (!container) return;

    const demo = integrationsNeedAccount();
    container.innerHTML = smartProviders.map(p => {
      if (p.id === 'homeassistant') return renderHomeAssistantCard(p, demo);
      const connClass = p.connected ? ' connected' : '';
      const statusHtml = p.connected
        ? `<div class="smart-provider-status"><span class="status-indicator connected"></span> Connected${p.last_sync ? ' · Last synced: ' + formatRelativeTime(p.last_sync) : ''}</div>`
        : `<div class="smart-provider-status"><span class="status-indicator"></span> Not connected</div>`;

      const disconnectHtml = isPendingConfirm('disconnect', p.id)
        ? inlineConfirmHtml('disconnect', p.id)
        : `<button class="btn-connect-provider disconnect" data-provider-action="disconnect" data-provider="${escapeHtml(p.id)}">Disconnect</button>`;
      const actionsHtml = p.connected
        ? `<div class="smart-provider-actions">
             <button class="btn-connect-provider reconnect" data-provider-action="reconnect" data-provider="${escapeHtml(p.id)}">Update Key</button>
             ${disconnectHtml}
           </div>`
        : `<div class="smart-provider-actions">
             <button class="btn-connect-provider ${demo ? 'needs-account' : 'connect'}" data-provider-action="connect" data-provider="${escapeHtml(p.id)}">${demo ? 'Needs account' : 'Connect'}</button>
           </div>`;

      return `
        <div class="smart-provider-card${connClass}">
          <div class="smart-provider-header">
            <div class="smart-provider-logo ${escapeHtml(p.id)}">${escapeHtml(p.name.charAt(0))}</div>
            <div class="smart-provider-info">
              <div class="smart-provider-name">${escapeHtml(p.name)}</div>
              <div class="smart-provider-desc">${escapeHtml(p.description)}</div>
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
          if (provider === 'homeassistant') {
            const urlInput = document.getElementById('haBaseUrl');
            if (urlInput) urlInput.focus();
            return;
          }
          openConnectModal(provider);
        } else if (action === 'disconnect') {
          if (integrationsNeedAccount()) {
            showToast(DEMO_INTEGRATION_MESSAGE, 'info');
            return;
          }
          requestInlineConfirm('disconnect', provider);
        }
      });
    });

    bindInlineConfirms(container, (kind, id) => {
      if (kind === 'disconnect') handleDisconnect(id);
    });

    const haForm = document.getElementById('haConnectForm');
    if (haForm) {
      haForm.addEventListener('submit', (e) => {
        e.preventDefault();
        connectHomeAssistant();
      });
    }
  }

  async function connectHomeAssistant() {
    const errorEl = document.getElementById('haConnectError');
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.remove('visible');
    }
    if (integrationsNeedAccount()) {
      showToast(DEMO_INTEGRATION_MESSAGE, 'info');
      return;
    }
    const baseUrl = (document.getElementById('haBaseUrl').value || '').trim();
    const token = (document.getElementById('haToken').value || '').trim();
    function showHaError(message) {
      if (!errorEl) return;
      errorEl.textContent = message;
      errorEl.classList.add('visible');
    }
    if (!baseUrl) {
      showHaError('Home Assistant URL is required');
      return;
    }
    if (!/^https:\/\//i.test(baseUrl)) {
      showHaError('Home Assistant URL must use HTTPS');
      return;
    }
    if (token.length < 20) {
      showHaError('Home Assistant token is required');
      return;
    }
    setButtonLoading('haConnectBtn', true);
    const result = await connectProvider('homeassistant', token, { base_url: baseUrl });
    setButtonLoading('haConnectBtn', false);
    if (guestMode) return;
    if (!result.ok) {
      showHaError(result.error || 'Connection failed');
      return;
    }
    showToast((result.data && result.data.message) || 'Connected to Home Assistant', 'success');
    const syncResult = await syncSmartDevices('homeassistant');
    if (!syncResult.ok) await loadHomeDevices();
    await loadSmartProviders();
    renderSmartProvidersGrid();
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
    if (hintEl) {
      if (provider === 'homeassistant') {
        hintEl.hidden = false;
        hintEl.innerHTML = haHelpDetailsHtml();
      } else if (prov.key_hint) {
        hintEl.hidden = false;
        hintEl.textContent = prov.key_hint;
      } else {
        hintEl.hidden = true;
        hintEl.textContent = '';
      }
    }
    keyLabel.textContent = prov.key_label || 'API Key';
    if (input) input.placeholder = prov.key_label || 'API key';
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
  function skeletonDeviceCards(count) {
    return Array(count).fill(0).map(() => `
      <div class="device-card skeleton-card" aria-hidden="true">
        <div class="device-card-header">
          <div class="device-icon skeleton"></div>
          <div class="skeleton skeleton-toggle"></div>
        </div>
        <div class="skeleton skeleton-text" style="width:70%;"></div>
        <div class="skeleton skeleton-text" style="width:50%;"></div>
        <div class="skeleton skeleton-text" style="width:40%;"></div>
      </div>`).join('');
  }

  function skeletonDashboardRoomCards(count) {
    return Array(count).fill(0).map(() => `
      <div class="room-card skeleton-card" aria-hidden="true">
        <div class="room-card-icon skeleton"></div>
        <div class="skeleton skeleton-text" style="width:70%;"></div>
        <div class="skeleton skeleton-text" style="width:50%;"></div>
      </div>`).join('');
  }

  function skeletonRoomDetailCards(count) {
    return Array(count).fill(0).map(() => `
      <div class="room-detail-card skeleton-card" aria-hidden="true">
        <div class="room-detail-header">
          <div class="room-detail-icon skeleton"></div>
          <div style="flex:1;">
            <div class="skeleton skeleton-text" style="width:55%;"></div>
            <div class="skeleton skeleton-text" style="width:40%;"></div>
          </div>
        </div>
        <div class="skeleton skeleton-row"></div>
        <div class="skeleton skeleton-row"></div>
        <div class="skeleton skeleton-row"></div>
      </div>`).join('');
  }

  function skeletonListRows(count) {
    return Array(count).fill(0).map(() => `
      <div class="admin-row skeleton-card" aria-hidden="true">
        <div style="flex:1;">
          <div class="skeleton skeleton-text" style="width:40%;"></div>
          <div class="skeleton skeleton-text" style="width:60%;"></div>
        </div>
        <div class="skeleton skeleton-chip"></div>
      </div>`).join('');
  }

  function skeletonAutomationCards(count) {
    return Array(count).fill(0).map(() => `
      <article class="automation-card skeleton-card" aria-hidden="true">
        <div class="automation-card-main">
          <div class="automation-icon skeleton"></div>
          <div class="automation-info" style="flex:1;">
            <div class="skeleton skeleton-text" style="width:45%;"></div>
            <div class="skeleton skeleton-text" style="width:70%;"></div>
          </div>
          <div class="skeleton skeleton-toggle"></div>
        </div>
        <div class="skeleton skeleton-text" style="width:80%;"></div>
        <div class="skeleton skeleton-row"></div>
      </article>`).join('');
  }

  function skeletonHistoryRows() {
    return `
      <div class="skeleton skeleton-row" aria-hidden="true"></div>
      <div class="skeleton skeleton-row" aria-hidden="true"></div>`;
  }

  function skeletonSceneChips() {
    return `
      <span class="skeleton skeleton-chip" aria-hidden="true"></span>
      <span class="skeleton skeleton-chip" aria-hidden="true"></span>
      <span class="skeleton skeleton-chip" aria-hidden="true"></span>`;
  }

  function showSkeleton() {
    const container = document.getElementById('favoriteDevices');
    if (container) {
      container.innerHTML = skeletonDeviceCards(6);
      container.setAttribute('aria-busy', 'true');
    }
    const rooms = document.getElementById('roomsScroll');
    if (rooms) {
      rooms.innerHTML = skeletonDashboardRoomCards(4);
      rooms.setAttribute('aria-busy', 'true');
    }
    const scenes = document.getElementById('scenesGrid');
    if (scenes && !guestMode) {
      scenes.innerHTML = skeletonSceneCards(4);
      scenes.setAttribute('aria-busy', 'true');
    }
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
        online: d.online !== false,
        provider: d.provider || null,
        model: d.model || '',
        favoriteKnown: true,
      })),
      rooms: state.rooms.map(r => Object.assign({}, r)),
      scenes: state.scenes.map(scene => Object.assign({}, scene, {
        actions: (scene.actions || []).map(action => Object.assign({}, action, {
          set: action.set ? Object.assign({}, action.set) : action.set,
        })),
      })),
    };
  }

  function restoreSampleHome() {
    ensureSampleSnapshot();
    state.devices = sampleSnapshot.devices.map(d => Object.assign({}, d));
    state.rooms = sampleSnapshot.rooms.map(r => Object.assign({}, r));
    state.scenes = sampleSnapshot.scenes.map(scene => Object.assign({}, scene, {
      actions: (scene.actions || []).map(action => Object.assign({}, action, {
        set: action.set ? Object.assign({}, action.set) : action.set,
      })),
    }));
    state.automations = demoAutomations();
    homeLocation = { latitude: 30.2672, longitude: -97.7431, timezone: 'America/Chicago' };
    automationDraft = null;
    sceneDraft = null;
    pendingConfirm = null;
    sceneActivateStatus = {};
    automationsLoaded = true;
    scenesLoaded = true;
    scenesLoadError = '';
    homeReady = true;
    homeLoadError = '';
    state.activeRoomFilter = 'all';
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
    const raw = row.raw_capabilities && typeof row.raw_capabilities === 'object' ? row.raw_capabilities : {};
    const flags = flagsFromRow(row);
    const stateDoc = row.state && typeof row.state === 'object' ? row.state : null;
    const haCapabilities = row.provider === 'homeassistant' && raw && !Array.isArray(raw) ? raw : null;
    let online = !(row.is_online === false || row.is_online === 0);
    if (stateDoc && stateDoc.online != null) online = !!stateDoc.online;
    let on = !!row.is_on;
    if (stateDoc && stateDoc.power != null) on = !!stateDoc.power;
    if (flags && flags.power === false) on = false;
    let brightness = row.brightness;
    if (stateDoc && stateDoc.brightness != null) brightness = stateDoc.brightness;
    if (flags && !flags.brightness) brightness = null;
    else if (brightness == null) brightness = 0;
    let colorTemp = row.color_temp;
    if (stateDoc && stateDoc.color_temp != null) colorTemp = stateDoc.color_temp;
    if (flags && !flags.color_temp) colorTemp = null;
    const color = row.color && typeof row.color === 'object'
      ? row.color
      : (stateDoc && stateDoc.color && typeof stateDoc.color === 'object' ? stateDoc.color : null);
    const temperature = row.temperature != null ? row.temperature : (stateDoc ? stateDoc.temperature : null);
    const humidity = row.humidity != null ? row.humidity : (stateDoc ? stateDoc.humidity : null);
    return {
      key: 'smart:' + row.id,
      source: 'smart',
      id: row.id,
      name: row.name || 'Smart device',
      vendorName: row.vendor_name || row.name || '',
      goveeType: row.govee_type || '',
      room: room || 'Unassigned',
      type: row.type || 'light',
      on: on,
      brightness: brightness,
      colorTemp: colorTemp == null ? null : colorTemp,
      color: color,
      temperature: temperature,
      humidity: humidity,
      speed: row.speed || 'Off',
      temp: row.temp == null ? 72 : row.temp,
      mode: row.mode || 'Auto',
      powerDraw: row.power_draw || 0,
      locked: row.type === 'lock' ? !!row.is_on : !(row.locked === false || row.locked === 0),
      favorite: hasFavorite ? !!row.favorite : false,
      favoriteKnown: hasFavorite,
      provider: row.provider || '',
      model: row.model || '',
      externalId: row.external_id || '',
      capabilities: flags || haCapabilities || {},
      haCapabilities: haCapabilities,
      state: stateDoc,
      online: online,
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
        <p>Connect Govee, LIFX, or Home Assistant in Settings.</p>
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
    const next = Object.assign({}, patch);
    delete next.smartAction;
    delete next.smartValue;
    delete next.capabilities;
    delete next.name;
    Object.assign(device, next);
    if (patch.capabilities) {
      device.capabilities = Object.assign({}, device.capabilities || {}, patch.capabilities);
    }
    if (patch.room !== undefined) {
      device.room = String(patch.room || '').trim() || 'Unassigned';
    }
    if (patch.name !== undefined) {
      const trimmed = String(patch.name).trim().slice(0, 100);
      device.name = trimmed || device.vendorName || device.name;
    }
    if (patch.brightness != null && brightnessRange(device)) {
      const range = brightnessRange(device);
      device.brightness = clampInt(patch.brightness, range.min, range.max);
    }
    if (patch.colorTemp != null && colorTempRange(device)) {
      const range = colorTempRange(device);
      device.colorTemp = clampInt(patch.colorTemp, range.min, range.max);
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
      const smartAction = patch.smartAction;
      const meta = device.source === 'smart' && !smartAction && (
        patch.room !== undefined || patch.favorite !== undefined || patch.name !== undefined
      );
      if (meta) {
        const body = {};
        if (patch.room !== undefined) body.room = device.room === 'Unassigned' ? '' : device.room;
        if (patch.favorite !== undefined) body.favorite = !!device.favorite;
        if (patch.name !== undefined) body.name = String(patch.name).trim().slice(0, 100);
        result = await apiRequest('/smart/devices/' + encodeURIComponent(device.id), {
          method: 'PATCH',
          body: JSON.stringify(body),
        });
      } else if (device.source === 'smart') {
        let action = smartAction || null;
        let value = patch.smartValue;
        if (!action && 'on' in patch) {
          if (!showsPower(device)) return;
          action = patch.on ? 'turn_on' : 'turn_off';
        } else if (!action && 'brightness' in patch) {
          const range = brightnessRange(device);
          if (!range) return;
          action = 'set_brightness';
          value = clampInt(patch.brightness, range.min, range.max);
        } else if (!action && 'colorTemp' in patch) {
          const range = colorTempRange(device);
          if (!range) return;
          action = 'set_color_temp';
          value = clampInt(patch.colorTemp, range.min, range.max);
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
        const message = result.error || 'Could not update that device.';
        Object.assign(device, before);
        device.controlError = message;
        syncRoomsFromDevices();
        refreshAllViews();
        showToast(message, 'error');
        return result;
      }
      device.controlError = '';
      if (result.data && result.data.device) {
        mergeServerDevice(device, result.data.device);
        device.controlError = '';
        syncRoomsFromDevices();
        if (options.render !== false) refreshAllViews();
      }
      return result;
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

  function renderDeleteAccountConfirm() {
    const slot = document.getElementById('deleteAccountActions');
    if (!slot) return;
    if (isPendingConfirm('account', 'me')) {
      slot.innerHTML = inlineConfirmHtml('account', 'me');
      bindInlineConfirms(slot, () => submitDeleteAccount());
      return;
    }
    slot.innerHTML = '<button type="submit" class="btn-danger" id="deleteAccountBtn">Delete my account</button>';
  }

  async function submitDeleteAccount() {
    if (guestMode || !authToken) return;
    hideAuthError('deleteAccountError');
    const passwordInput = document.getElementById('deleteAccountPassword');
    const password = passwordInput ? passwordInput.value : '';
    if (!password) {
      showAuthError('deleteAccountError', 'Enter your password to delete the account.');
      renderDeleteAccountConfirm();
      return;
    }
    const button = document.getElementById('deleteAccountBtn');
    if (button) setButtonLoading('deleteAccountBtn', true);
    const result = await apiRequest('/auth/me', {
      method: 'DELETE',
      body: JSON.stringify({ password: password }),
    });
    if (button) setButtonLoading('deleteAccountBtn', false);
    if (guestMode) return;
    if (!result.ok) {
      showAuthError('deleteAccountError', routeMissingMessage(result, "Account deletion isn't available on the server yet."));
      renderDeleteAccountConfirm();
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
      requestInlineConfirm('account', 'me');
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
    el.removeAttribute('aria-busy');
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
      const action = revoked || used
        ? ''
        : (isPendingConfirm('invite', code)
          ? inlineConfirmHtml('invite', code)
          : `<button type="button" class="btn-danger-quiet" data-revoke-invite="${escapeHtml(code)}">Revoke</button>`);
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
      btn.addEventListener('click', () => requestInlineConfirm('invite', btn.getAttribute('data-revoke-invite')));
    });
    bindInlineConfirms(el, (kind, id) => {
      if (kind === 'invite') revokeInvite(id);
    });
  }

  function renderUserList(users, note) {
    const el = document.getElementById('adminUsers');
    if (!el) return;
    el.removeAttribute('aria-busy');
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
          <div class="admin-row-actions">
            <button type="button" class="btn-sync-all" data-reset-user="${escapeHtml(id)}" data-reset-email="${escapeHtml(email)}">Send reset email</button>
            ${isPendingConfirm('user', id)
              ? inlineConfirmHtml('user', id)
              : `<button type="button" class="btn-danger-quiet" data-delete-user="${escapeHtml(id)}" data-delete-email="${escapeHtml(email)}">Delete</button>`}
          </div>
        </div>`;
    }).join('');
    el.querySelectorAll('[data-delete-user]').forEach(btn => {
      btn.addEventListener('click', () => requestInlineConfirm('user', btn.getAttribute('data-delete-user')));
    });
    bindInlineConfirms(el, (kind, id) => {
      if (kind === 'user') {
        const user = users.find(item => String(item.id) === String(id));
        deleteAdminUser(id, user && user.email);
      }
    });
    el.querySelectorAll('[data-reset-user]').forEach(btn => {
      btn.addEventListener('click', () => sendAdminReset(btn.getAttribute('data-reset-user'), btn.getAttribute('data-reset-email'), btn));
    });
  }

  async function sendAdminReset(id, email, button) {
    if (id == null || id === '' || guestMode) return;
    if (button) button.disabled = true;
    const result = await apiRequest('/admin/users/' + encodeURIComponent(id) + '/reset', { method: 'POST' });
    if (button) button.disabled = false;
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (result.status === 503) {
      showToast("Email isn't set up yet", 'info');
      return;
    }
    if (!result.ok) {
      showToast(result.error || 'Could not send the reset email.', 'error');
      return;
    }
    showToast((result.data && result.data.message) || 'Password reset email sent', 'success');
  }

  async function loadAdminLists() {
    if (guestMode || !currentUser || currentUser.is_admin !== true) return;
    const invitesEl = document.getElementById('adminInvites');
    const usersEl = document.getElementById('adminUsers');
    if (invitesEl) {
      invitesEl.innerHTML = skeletonListRows(3);
      invitesEl.setAttribute('aria-busy', 'true');
    }
    if (usersEl) {
      usersEl.innerHTML = skeletonListRows(3);
      usersEl.setAttribute('aria-busy', 'true');
    }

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

  function fillLocationForm(location) {
    const lat = document.getElementById('locationLat');
    const lng = document.getElementById('locationLng');
    const tz = document.getElementById('locationTz');
    if (!lat || !lng || !tz) return;
    if (document.activeElement !== lat) lat.value = location && location.latitude != null ? String(location.latitude) : '';
    if (document.activeElement !== lng) lng.value = location && location.longitude != null ? String(location.longitude) : '';
    if (document.activeElement !== tz) {
      tz.value = (location && location.timezone) || browserTimeZone();
    }
  }

  async function loadLocationForm() {
    const saved = document.getElementById('locationSaved');
    if (saved && document.activeElement && !document.getElementById('locationForm').contains(document.activeElement)) {
      saved.hidden = true;
    }
    if (guestMode) {
      fillLocationForm(homeLocation || { latitude: 30.2672, longitude: -97.7431, timezone: 'America/Chicago' });
      return;
    }
    const result = await apiRequest('/me/location', { method: 'GET' });
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (result.ok && result.data) {
      homeLocation = result.data.location;
      fillLocationForm(homeLocation);
      return;
    }
    fillLocationForm(null);
  }

  function timezoneLooksLikeOffset(value) {
    return /^[+-]?\d{1,2}(:\d{2})?$/.test(value) || /^(UTC|GMT)[+-]\d/i.test(value);
  }

  async function saveLocation(event) {
    event.preventDefault();
    hideAuthError('locationError');
    const latInput = document.getElementById('locationLat');
    const lngInput = document.getElementById('locationLng');
    const tzInput = document.getElementById('locationTz');
    const saved = document.getElementById('locationSaved');
    const latitude = Number(latInput.value);
    const longitude = Number(lngInput.value);
    const timezone = tzInput.value.trim();
    if (latInput.value.trim() === '' || lngInput.value.trim() === '' || !timezone) {
      showAuthError('locationError', 'latitude, longitude, and timezone are required');
      return;
    }
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      showAuthError('locationError', 'latitude must be a number from -90 to 90');
      return;
    }
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      showAuthError('locationError', 'longitude must be a number from -180 to 180');
      return;
    }
    if (timezoneLooksLikeOffset(timezone)) {
      showAuthError('locationError', 'timezone must be an IANA timezone name');
      return;
    }
    const body = { latitude: latitude, longitude: longitude, timezone: timezone };
    if (guestMode) {
      homeLocation = body;
      if (saved) {
        saved.hidden = false;
        saved.textContent = 'Saved in this demo. Nothing was sent to a server.';
      }
      return;
    }
    setButtonLoading('saveLocationBtn', true);
    const result = await apiRequest('/me/location', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    setButtonLoading('saveLocationBtn', false);
    if (guestMode) return;
    if (result.status === 401) {
      await expireSession();
      return;
    }
    if (!result.ok) {
      showAuthError('locationError', result.error || 'Could not save your location.');
      return;
    }
    homeLocation = (result.data && result.data.location) || body;
    fillLocationForm(homeLocation);
    if (saved) {
      saved.hidden = false;
      saved.textContent = 'Location saved. Automations use ' + homeLocation.timezone + '.';
    }
    showToast('Location saved', 'success');
  }

  function useMyLocation() {
    hideAuthError('locationError');
    if (!navigator.geolocation) {
      showAuthError('locationError', 'This browser cannot read your location.');
      return;
    }
    const button = document.getElementById('useMyLocationBtn');
    if (button) button.disabled = true;
    navigator.geolocation.getCurrentPosition((position) => {
      if (button) button.disabled = false;
      const lat = document.getElementById('locationLat');
      const lng = document.getElementById('locationLng');
      if (lat) lat.value = position.coords.latitude.toFixed(5);
      if (lng) lng.value = position.coords.longitude.toFixed(5);
      const tz = document.getElementById('locationTz');
      if (tz && !tz.value.trim()) tz.value = browserTimeZone();
    }, () => {
      if (button) button.disabled = false;
      showAuthError('locationError', 'Location permission was denied. Enter the coordinates instead.');
    }, { enableHighAccuracy: false, maximumAge: 60000, timeout: 10000 });
  }

  function initLocationForm() {
    const form = document.getElementById('locationForm');
    if (form && form.dataset.bound !== '1') {
      form.dataset.bound = '1';
      form.addEventListener('submit', saveLocation);
    }
    const geo = document.getElementById('useMyLocationBtn');
    if (geo && geo.dataset.bound !== '1') {
      geo.dataset.bound = '1';
      geo.addEventListener('click', useMyLocation);
    }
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
    loadScenes();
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
    initLocationForm();
    initAutomationUi();
    initSceneUi();
    bindSyncButton();
    bindDeviceDetail();
    bindChromeControls();
    applyInviteFromUrl();

    // Deep link: sample home only. Do not call /auth/me or anything else.
    if (wantsGuestDemo()) {
      enterGuestMode();
      return;
    }

    // ?reset=<token> opens the new-password screen and does not resume a session.
    if (hasResetLink()) {
      showAuthScreen();
      showAuthTab('reset');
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
