// ==========================================================================
// FilesHelper — App lock (6-digit passcode + Face ID / Touch ID / Windows Hello)
//
// Biometrics use WebAuthn with the device's platform authenticator, which is how
// a web app can ask iOS for Face ID. No server is involved: the credential id is
// kept on this device and the assertion must carry the "user verified" flag.
//
// This is a privacy lock for the app UI. Files in browser storage are not
// encrypted, so it protects against someone picking up the unlocked phone,
// not against forensic access to the device.
// ==========================================================================

import { getLang, t, escapeHtml } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import { showToast, openSheet, openActionSheet, closeSheet } from './ui.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);

const CONFIG_KEY = 'fh_lock_v1';
const FAIL_KEY = 'fh_lock_fail_v1';
const SESSION_KEY = 'fh_lock_session_v2';
const PIN_LENGTH = 6;
const PBKDF2_ITERATIONS = 150000;
const DEFAULT_AUTO_LOCK_MS = 60 * 1000;

export const AUTO_LOCK_OPTIONS = [
  { ms: 0, vi: 'Ngay khi rời ứng dụng', en: 'Immediately' },
  { ms: 60 * 1000, vi: 'Sau 1 phút', en: 'After 1 minute' },
  { ms: 5 * 60 * 1000, vi: 'Sau 5 phút', en: 'After 5 minutes' },
  { ms: 15 * 60 * 1000, vi: 'Sau 15 phút', en: 'After 15 minutes' },
];

let locked = false;
let lockRoot = null;
let hiddenAt = 0;
let onUnlockCallback = null;
let onLockCallback = null;
let bioAvailablePromise = null;
let nativeInteractionUntil = 0;
let nativeClearTimer = null;

function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
  } catch {
    return null;
  }
}

function saveSession(obj) {
  try {
    if (obj) sessionStorage.setItem(SESSION_KEY, JSON.stringify(obj));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {}
}

function markSessionUnlocked() {
  saveSession({ unlocked: true, at: Date.now(), hiddenAt: 0 });
}

function markSessionHidden(ts) {
  const prev = loadSession();
  if (prev?.unlocked) {
    saveSession({ ...prev, hiddenAt: ts });
  }
}

function isNativeInteractionActive() {
  return nativeInteractionUntil > Date.now();
}

/**
 * Call right before opening an iOS native sheet (file picker, photo picker,
 * Web Share sheet, or WebAuthn enrollment) so the temporary window blur /
 * visibility change does not falsely lock the active session.
 */
export function beginNativeInteraction(maxMs = 120000) {
  if (nativeClearTimer) {
    clearTimeout(nativeClearTimer);
    nativeClearTimer = null;
  }
  nativeInteractionUntil = Date.now() + maxMs;
}

export function endNativeInteraction(graceMs = 600) {
  if (nativeClearTimer) clearTimeout(nativeClearTimer);
  nativeClearTimer = setTimeout(() => {
    nativeInteractionUntil = 0;
    nativeClearTimer = null;
  }, graceMs);
}

/**
 * Call right before a Service Worker update reload so the active unlocked
 * session continues smoothly after the reload without asking for passcode again.
 */
export function markUpdateReload() {
  if (!isLockEnabled() || locked) return;
  saveSession({
    unlocked: true,
    at: Date.now(),
    hiddenAt: 0,
    updateGraceUntil: Date.now() + 20000,
  });
}

// ==========================================================================
// Config & crypto helpers
// ==========================================================================

function loadConfig() {
  try {
    const cfg = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null');
    if (cfg && cfg.enabled && cfg.hash && cfg.salt) return cfg;
  } catch {}
  return null;
}

function saveConfig(cfg) {
  if (cfg) localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
  else localStorage.removeItem(CONFIG_KEY);
}

function toB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromB64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function derivePinHash(pin, saltB64, iterations) {
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64), iterations },
    keyMaterial,
    256
  );
  return toB64(bits);
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyPin(pin) {
  const cfg = loadConfig();
  if (!cfg) return false;
  const hash = await derivePinHash(pin, cfg.salt, cfg.iter || PBKDF2_ITERATIONS);
  return constantTimeEqual(hash, cfg.hash);
}

async function buildPinConfig(pin, previous = null) {
  const salt = toB64(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await derivePinHash(pin, salt, PBKDF2_ITERATIONS);
  return {
    enabled: true,
    salt,
    hash,
    iter: PBKDF2_ITERATIONS,
    length: PIN_LENGTH,
    bio: previous?.bio || null,
    autoLock: previous?.autoLock ?? DEFAULT_AUTO_LOCK_MS,
  };
}

// Escalating delay after wrong passcodes (no data is ever wiped automatically)
function getFailState() {
  try {
    return JSON.parse(localStorage.getItem(FAIL_KEY) || '{"count":0,"until":0}');
  } catch {
    return { count: 0, until: 0 };
  }
}

function registerFailure() {
  const st = getFailState();
  st.count += 1;
  const delays = { 5: 30, 6: 60, 7: 300 };
  const sec = st.count >= 8 ? 900 : (delays[st.count] || 0);
  st.until = sec ? Date.now() + sec * 1000 : 0;
  localStorage.setItem(FAIL_KEY, JSON.stringify(st));
  return st;
}

function clearFailures() {
  localStorage.removeItem(FAIL_KEY);
}

// ==========================================================================
// Biometrics (WebAuthn platform authenticator)
// ==========================================================================

function isAppleDevice() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod|Macintosh/i.test(ua);
}

export function biometricLabel() {
  if (isAppleDevice()) return 'Face ID / Touch ID';
  if (/Windows/i.test(navigator.userAgent || '')) return 'Windows Hello';
  return L('Sinh trắc học', 'Biometrics');
}

export function isBiometricAvailable() {
  if (!bioAvailablePromise) {
    bioAvailablePromise = (async () => {
      try {
        if (!window.isSecureContext || !window.PublicKeyCredential) return false;
        if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') return false;
        return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      } catch {
        return false;
      }
    })();
  }
  return bioAvailablePromise;
}

async function enrollBiometric() {
  beginNativeInteraction(65000);
  try {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'FilesHelper' },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: 'FilesHelper',
          displayName: L('Khóa ứng dụng FilesHelper', 'FilesHelper app lock'),
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },   // ES256
          { type: 'public-key', alg: -257 }, // RS256
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required',
          residentKey: 'preferred',
        },
        attestation: 'none',
        timeout: 60000,
      },
    });
    if (!cred) throw new Error('No credential');
    return toB64(cred.rawId);
  } finally {
    endNativeInteraction(500);
  }
}

async function verifyBiometric() {
  const cfg = loadConfig();
  if (!cfg?.bio?.id) return false;
  beginNativeInteraction(65000);
  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id: fromB64(cfg.bio.id), transports: ['internal', 'hybrid'] }],
        userVerification: 'required',
        timeout: 60000,
      },
    });
    if (!assertion) return false;
    const authData = new Uint8Array(assertion.response.authenticatorData);
    const userVerified = authData.length > 32 && (authData[32] & 0x04) !== 0;
    return toB64(assertion.rawId) === cfg.bio.id && userVerified;
  } finally {
    endNativeInteraction(400);
  }
}

// ==========================================================================
// Keypad component (used by the lock screen and the settings sheets)
// ==========================================================================

function keypadHtml({ showBio }) {
  const key = (d, letters = '') => `
    <button type="button" class="pin-key" data-digit="${d}">
      <span class="pin-key-digit">${d}</span>
      <span class="pin-key-letters">${letters}</span>
    </button>`;
  return `
    <div class="pin-dots" aria-live="polite">${'<span class="pin-dot"></span>'.repeat(PIN_LENGTH)}</div>
    <div class="pin-msg" aria-live="assertive"></div>
    <div class="pin-pad">
      ${key(1)}${key(2, 'ABC')}${key(3, 'DEF')}
      ${key(4, 'GHI')}${key(5, 'JKL')}${key(6, 'MNO')}
      ${key(7, 'PQRS')}${key(8, 'TUV')}${key(9, 'WXYZ')}
      ${showBio ? `<button type="button" class="pin-key pin-key-icon" data-bio aria-label="${escapeHtml(biometricLabel())}">${Icons.faceId(30)}</button>` : '<span></span>'}
      ${key(0)}
      <button type="button" class="pin-key pin-key-icon" data-del aria-label="${escapeHtml(L('Xóa', 'Delete'))}">${Icons.backspace(26)}</button>
    </div>
  `;
}

function mountKeypad(host, { onComplete, onBio = null }) {
  let value = '';
  let busy = false;
  const dots = host.querySelectorAll('.pin-dot');
  const msg = host.querySelector('.pin-msg');
  const dotsWrap = host.querySelector('.pin-dots');

  const paint = () => dots.forEach((d, i) => d.classList.toggle('filled', i < value.length));
  const api = {
    reset(message = '', isError = false) {
      value = '';
      paint();
      msg.textContent = message;
      msg.classList.toggle('error', isError);
      if (isError) {
        dotsWrap.classList.remove('shake');
        void dotsWrap.offsetWidth;
        dotsWrap.classList.add('shake');
      }
    },
    setMessage(message, isError = false) {
      msg.textContent = message;
      msg.classList.toggle('error', isError);
    },
    setBusy(v) {
      busy = v;
      host.classList.toggle('busy', v);
    },
  };

  const press = async (d) => {
    if (busy || value.length >= PIN_LENGTH) return;
    value += d;
    paint();
    if (value.length === PIN_LENGTH) {
      const pin = value;
      busy = true;
      try {
        await onComplete(pin, api);
      } finally {
        busy = false;
      }
    }
  };
  const del = () => {
    if (busy) return;
    value = value.slice(0, -1);
    paint();
  };

  host.querySelectorAll('[data-digit]').forEach((b) => b.addEventListener('click', () => press(b.dataset.digit)));
  host.querySelector('[data-del]')?.addEventListener('click', del);
  host.querySelector('[data-bio]')?.addEventListener('click', () => onBio && onBio(api));

  const onKey = (e) => {
    if (!host.isConnected) {
      document.removeEventListener('keydown', onKey);
      return;
    }
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      press(e.key);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      del();
    }
  };
  document.addEventListener('keydown', onKey);
  api.detach = () => document.removeEventListener('keydown', onKey);
  return api;
}

function promptPin({ title, subtitle = '', verify = null }) {
  // Resolves with the entered PIN, or null when the sheet is closed
  return new Promise((resolve) => {
    let settled = false;
    let keypad = null;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      keypad?.detach();
      resolve(v);
    };
    openSheet({
      title,
      bodyHtml: `
        <div class="pin-sheet">
          ${subtitle ? `<p class="pin-sheet-sub">${escapeHtml(subtitle)}</p>` : ''}
          <div class="pin-host">${keypadHtml({ showBio: false })}</div>
        </div>
      `,
      onClose: () => finish(null),
      onMount(backdrop, close) {
        keypad = mountKeypad(backdrop.querySelector('.pin-host'), {
          onComplete: async (pin, api) => {
            if (verify) {
              api.setBusy(true);
              const ok = await verify(pin);
              api.setBusy(false);
              if (!ok) {
                api.reset(L('Sai mã, hãy thử lại', 'Wrong passcode, try again'), true);
                return;
              }
            }
            finish(pin);
            close();
          },
        });
      },
    });
  });
}

async function promptNewPin() {
  const first = await promptPin({
    title: L('Tạo mã mở khóa', 'Create a passcode'),
    subtitle: L(`Nhập ${PIN_LENGTH} chữ số. Bạn sẽ cần mã này nếu ${biometricLabel()} không dùng được.`, `Enter ${PIN_LENGTH} digits. You will need it whenever ${biometricLabel()} is unavailable.`),
  });
  if (!first) return null;
  await new Promise((r) => setTimeout(r, 320));
  const second = await promptPin({
    title: L('Nhập lại mã', 'Confirm passcode'),
    subtitle: L('Nhập lại để xác nhận.', 'Enter it again to confirm.'),
  });
  if (!second) return null;
  if (first !== second) {
    showToast(L('Hai lần nhập không khớp, hãy thử lại', 'Passcodes did not match, try again'), 'error');
    return null;
  }
  return first;
}

// ==========================================================================
// Lock screen
// ==========================================================================

export function isLockEnabled() {
  return loadConfig() !== null;
}

export function isLocked() {
  return locked;
}

function pauseMedia() {
  document.querySelectorAll('video, audio').forEach((m) => {
    try { m.pause(); } catch {}
  });
}

function formatWait(ms) {
  const s = Math.ceil(ms / 1000);
  if (s >= 60) return L(`${Math.ceil(s / 60)} phút`, `${Math.ceil(s / 60)} min`);
  return L(`${s} giây`, `${s}s`);
}

async function tryBiometricUnlock(keypad, { silent = false } = {}) {
  try {
    keypad?.setMessage(L(`Đang chờ ${biometricLabel()}…`, `Waiting for ${biometricLabel()}…`));
    const ok = await verifyBiometric();
    if (ok) {
      unlock();
      return true;
    }
    keypad?.setMessage(L('Không xác thực được, hãy nhập mã', 'Not verified, enter your passcode'), true);
  } catch (err) {
    // NotAllowedError = user cancelled, or Safari wants a tap before showing Face ID
    if (!silent || err?.name !== 'NotAllowedError') {
      keypad?.setMessage(L(`Chạm biểu tượng để dùng ${biometricLabel()}, hoặc nhập mã`, `Tap the icon to use ${biometricLabel()}, or enter your passcode`));
    } else {
      keypad?.setMessage('');
    }
  }
  return false;
}

function renderLockScreen() {
  const cfg = loadConfig();
  if (!cfg) return;
  if (!lockRoot) {
    lockRoot = document.createElement('div');
    lockRoot.className = 'lock-screen';
    lockRoot.setAttribute('role', 'dialog');
    lockRoot.setAttribute('aria-modal', 'true');
    document.body.appendChild(lockRoot);
  }
  const showBio = Boolean(cfg.bio?.id);
  lockRoot.innerHTML = `
    <div class="lock-inner">
      <img class="lock-logo" src="/icons/icon-180.png" alt="FilesHelper" />
      <div class="lock-title">${escapeHtml(L('FilesHelper đã khóa', 'FilesHelper is locked'))}</div>
      <div class="lock-sub">${escapeHtml(showBio ? L(`Dùng ${biometricLabel()} hoặc nhập mã`, `Use ${biometricLabel()} or enter your passcode`) : L('Nhập mã để mở', 'Enter your passcode'))}</div>
      <div class="pin-host">${keypadHtml({ showBio })}</div>
      <button type="button" class="lock-forgot" id="lock-forgot">${escapeHtml(L('Quên mã?', 'Forgot passcode?'))}</button>
    </div>
  `;

  const keypad = mountKeypad(lockRoot.querySelector('.pin-host'), {
    onComplete: async (pin, api) => {
      const fail = getFailState();
      if (fail.until > Date.now()) {
        api.reset(L(`Thử lại sau ${formatWait(fail.until - Date.now())}`, `Try again in ${formatWait(fail.until - Date.now())}`), true);
        return;
      }
      api.setBusy(true);
      const ok = await verifyPin(pin);
      api.setBusy(false);
      if (ok) {
        clearFailures();
        unlock();
        return;
      }
      const st = registerFailure();
      const wait = st.until > Date.now() ? L(` Đợi ${formatWait(st.until - Date.now())}.`, ` Wait ${formatWait(st.until - Date.now())}.`) : '';
      api.reset(L(`Sai mã (${st.count} lần).${wait}`, `Wrong passcode (${st.count}).${wait}`), true);
    },
    onBio: (api) => tryBiometricUnlock(api),
  });
  lockRoot._keypad = keypad;

  lockRoot.querySelector('#lock-forgot').addEventListener('click', () => renderForgotPanel());

  if (showBio) {
    // Safari may require a tap first; then the Face ID button stays available
    setTimeout(() => {
      if (locked) tryBiometricUnlock(keypad, { silent: true });
    }, 250);
  }
}

function renderForgotPanel() {
  if (!lockRoot) return;
  lockRoot._keypad?.detach();
  lockRoot.innerHTML = `
    <div class="lock-inner lock-forgot-panel">
      <div class="viewer-state-icon warn">${Icons.info(30)}</div>
      <div class="lock-title">${escapeHtml(L('Quên mã mở khóa', 'Forgot passcode'))}</div>
      <p class="lock-sub">${escapeHtml(L(
        'Không có cách lấy lại mã. Để dùng lại FilesHelper, bạn phải xóa toàn bộ tệp đang lưu trong ứng dụng trên thiết bị này. Hành động này không hoàn tác được.',
        'A passcode cannot be recovered. To use FilesHelper again you must erase every file stored by the app on this device. This cannot be undone.'
      ))}</p>
      <div class="viewer-state-actions">
        <button type="button" class="pill-btn subtle" id="lock-back">${escapeHtml(t('back'))}</button>
        <button type="button" class="pill-btn danger" id="lock-erase">${escapeHtml(L('Xóa dữ liệu & tắt khóa', 'Erase data & remove lock'))}</button>
      </div>
    </div>
  `;
  lockRoot.querySelector('#lock-back').addEventListener('click', () => renderLockScreen());
  lockRoot.querySelector('#lock-erase').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      await Storage.resetAllData();
    } catch {}
    saveConfig(null);
    clearFailures();
    window.location.reload();
  });
}

function showPrivacyShield() {
  if (!isLockEnabled()) return;
  pauseMedia();
  document.documentElement.classList.add('privacy-shield-on');
  // Force synchronous style flush so WebKit commits the cover layer before iOS
  // captures the App Switcher (multitasking) snapshot.
  void document.documentElement.offsetHeight;
}

function hidePrivacyShield() {
  document.documentElement.classList.remove('privacy-shield-on');
}

export function lockNow({ keepShield = false } = {}) {
  if (!isLockEnabled()) return;
  locked = true;
  hiddenAt = 0;
  saveSession(null);
  pauseMedia();
  closeSheet();
  if (typeof onLockCallback === 'function') {
    try { onLockCallback(); } catch {}
  }
  document.documentElement.classList.add('app-locked');
  if (keepShield || document.visibilityState === 'hidden') {
    // Keep the zero-latency pre-mounted privacy shield up while backgrounded;
    // defer building the interactive keypad / triggering Face ID until visible.
    document.documentElement.classList.add('privacy-shield-on');
    void document.documentElement.offsetHeight;
  } else {
    renderLockScreen();
    hidePrivacyShield();
  }
}

function unlock() {
  locked = false;
  hiddenAt = 0;
  markSessionUnlocked();
  document.documentElement.classList.remove('app-locked', 'privacy-shield-on');
  lockRoot?._keypad?.detach();
  lockRoot?.remove();
  lockRoot = null;
  if (typeof onUnlockCallback === 'function') onUnlockCallback();
}

function handleReturnToApp() {
  const cfg = loadConfig();
  if (!cfg) {
    hidePrivacyShield();
    return;
  }
  if (document.visibilityState !== 'visible') return;

  if (isNativeInteractionActive()) {
    endNativeInteraction(600);
    if (!locked) {
      hiddenAt = 0;
      markSessionUnlocked();
      hidePrivacyShield();
    }
    return;
  }

  const sess = loadSession();
  const leftAt = hiddenAt || sess?.hiddenAt || 0;
  hiddenAt = 0;

  if (locked) {
    if (!lockRoot) renderLockScreen();
    hidePrivacyShield();
    return;
  }

  const autoLockMs = cfg.autoLock ?? 0;
  if (leftAt > 0 && Date.now() - leftAt >= autoLockMs) {
    lockNow();
    return;
  }

  markSessionUnlocked();
  hidePrivacyShield();
}

/**
 * Call as early as possible at boot (before rendering file names).
 */
export function initLock({ onUnlock = null, onLock = null } = {}) {
  onUnlockCallback = onUnlock;
  onLockCallback = onLock;

  const cfg = loadConfig();
  if (cfg) {
    const sess = loadSession();
    const now = Date.now();
    const autoLockMs = cfg.autoLock ?? 0;
    const hasUpdateGrace = Boolean(sess?.updateGraceUntil && sess.updateGraceUntil > now);
    const hasActiveSession = Boolean(
      sess?.unlocked &&
      (!sess.hiddenAt || (autoLockMs > 0 && (now - sess.hiddenAt) < autoLockMs))
    );

    if (hasUpdateGrace || hasActiveSession) {
      locked = false;
      hiddenAt = 0;
      markSessionUnlocked();
      document.documentElement.classList.remove('app-locked', 'privacy-shield-on');
    } else {
      lockNow();
    }
  } else {
    document.documentElement.classList.remove('app-locked', 'privacy-shield-on');
  }

  // 1. window blur fires FIRST on iOS when swiping up to App Switcher / Control Center
  window.addEventListener('blur', () => {
    if (!loadConfig() || isNativeInteractionActive()) return;
    showPrivacyShield();
  });

  // 2. pagehide fires when backgrounding or unloading on iOS WebKit
  window.addEventListener('pagehide', () => {
    const c = loadConfig();
    if (!c || isNativeInteractionActive()) return;
    showPrivacyShield();
    if (!locked) {
      hiddenAt = Date.now();
      markSessionHidden(hiddenAt);
      if (!(c.autoLock ?? 0)) lockNow({ keepShield: true });
    }
  });

  // 3. visibilitychange handles true backgrounding & resume
  document.addEventListener('visibilitychange', () => {
    const c = loadConfig();
    if (!c) return;
    if (document.visibilityState === 'hidden') {
      if (isNativeInteractionActive()) return;
      showPrivacyShield();
      if (!locked) {
        hiddenAt = Date.now();
        markSessionHidden(hiddenAt);
        if (!(c.autoLock ?? 0)) lockNow({ keepShield: true });
      }
    } else {
      handleReturnToApp();
    }
  });

  // 4. focus / pageshow smoothly unveil the privacy shield if session is still valid
  window.addEventListener('focus', handleReturnToApp);
  window.addEventListener('pageshow', handleReturnToApp);
}

// ==========================================================================
// Settings UI (Manage tab → Security)
// ==========================================================================

export function getStatusLabel() {
  const cfg = loadConfig();
  if (!cfg) return L('Đang tắt', 'Off');
  return cfg.bio?.id ? L(`Mã + ${biometricLabel()}`, `Passcode + ${biometricLabel()}`) : L('Mã 6 số', '6-digit passcode');
}

function autoLockLabel(ms) {
  const opt = AUTO_LOCK_OPTIONS.find((o) => o.ms === ms) || AUTO_LOCK_OPTIONS[0];
  return getLang() === 'vi' ? opt.vi : opt.en;
}

async function enableLockFlow(onChanged) {
  if (!window.isSecureContext || !crypto?.subtle) {
    showToast(L('Cần mở qua HTTPS để bật khóa', 'HTTPS is required to enable the lock'), 'error');
    return;
  }
  const pin = await promptNewPin();
  if (!pin) return;
  saveConfig(await buildPinConfig(pin));
  clearFailures();
  markSessionUnlocked();
  showToast(L('Đã bật khóa ứng dụng', 'App lock enabled'), 'success');
  onChanged?.();
  if (await isBiometricAvailable()) {
    setTimeout(() => offerBiometric(onChanged), 350);
  }
}

function offerBiometric(onChanged) {
  openSheet({
    title: L(`Dùng ${biometricLabel()}?`, `Use ${biometricLabel()}?`),
    bodyHtml: `
      <div class="pin-sheet">
        <div class="bio-hero">${Icons.faceId(54)}</div>
        <p class="pin-sheet-sub">${escapeHtml(L(
          `Mở FilesHelper nhanh bằng ${biometricLabel()}. Thiết bị có thể lưu một passkey tên "FilesHelper" trong Mật khẩu, đây chỉ là khóa mở ứng dụng.`,
          `Unlock FilesHelper quickly with ${biometricLabel()}. Your device may save a passkey named "FilesHelper" in Passwords; it is only used to unlock this app.`
        ))}</p>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="bio-later">${escapeHtml(L('Để sau', 'Not now'))}</button>
      <button type="button" class="btn btn-primary" id="bio-enable">${escapeHtml(L('Bật', 'Enable'))}</button>
    `,
    onMount(backdrop, close) {
      backdrop.querySelector('#bio-later').addEventListener('click', close);
      // WebAuthn must be called directly from the tap so Safari shows Face ID
      backdrop.querySelector('#bio-enable').addEventListener('click', () => {
        enrollBiometric().then((id) => {
          const cfg = loadConfig();
          if (!cfg) return;
          cfg.bio = { id, createdAt: Date.now() };
          saveConfig(cfg);
          close();
          showToast(L(`Đã bật ${biometricLabel()}`, `${biometricLabel()} enabled`), 'success');
          onChanged?.();
        }).catch((err) => {
          showToast(err?.name === 'NotAllowedError'
            ? L('Đã hủy hoặc thiết bị từ chối', 'Cancelled or refused by the device')
            : (err?.message || 'WebAuthn error'), 'error');
        });
      });
    },
  });
}

async function requireCurrentPin(title) {
  const pin = await promptPin({ title, subtitle: L('Nhập mã hiện tại để tiếp tục.', 'Enter your current passcode to continue.'), verify: verifyPin });
  return Boolean(pin);
}

export async function openSecuritySheet(onChanged) {
  const cfg = loadConfig();
  const bioAvailable = await isBiometricAvailable();

  if (!cfg) {
    openSheet({
      title: L('Khóa ứng dụng', 'App lock'),
      bodyHtml: `
        <div class="pin-sheet">
          <div class="bio-hero">${Icons.lock(48)}</div>
          <p class="pin-sheet-sub">${escapeHtml(L(
            `Yêu cầu mã 6 số${bioAvailable ? ` hoặc ${biometricLabel()}` : ''} mỗi khi mở FilesHelper.`,
            `Require a 6-digit passcode${bioAvailable ? ` or ${biometricLabel()}` : ''} every time FilesHelper opens.`
          ))}</p>
          <div class="info-callout">${escapeHtml(L(
            'Khóa này ngăn người khác mở FilesHelper trên thiết bị của bạn. Dữ liệu trong bộ nhớ trình duyệt không được mã hóa. Nếu quên mã, cách duy nhất là xóa toàn bộ tệp trong ứng dụng.',
            'The lock stops other people from opening FilesHelper on your device. Data in browser storage is not encrypted. If you forget the passcode, the only way back in is erasing all files in the app.'
          ))}</div>
        </div>
      `,
      footerHtml: `<button type="button" class="btn btn-primary" id="sec-enable">${Icons.lock(16)} ${escapeHtml(L('Bật khóa bằng mã', 'Turn on passcode'))}</button>`,
      onMount(backdrop, close) {
        backdrop.querySelector('#sec-enable').addEventListener('click', () => {
          close();
          setTimeout(() => enableLockFlow(onChanged), 320);
        });
      },
    });
    return;
  }

  openSheet({
    title: L('Khóa ứng dụng', 'App lock'),
    bodyHtml: `
      <div class="ios-card">
        ${bioAvailable ? `
          <div class="setting-row">
            <div class="setting-left">
              <div class="setting-icon" style="background:rgba(36,180,126,0.13);color:#059669;">${Icons.faceId(18)}</div>
              <div>
                <div class="setting-title">${escapeHtml(biometricLabel())}</div>
                <div class="setting-sub">${escapeHtml(L('Mở khóa không cần nhập mã', 'Unlock without typing the passcode'))}</div>
              </div>
            </div>
            <label class="switch"><input type="checkbox" id="sec-bio" ${cfg.bio?.id ? 'checked' : ''} /><span class="switch-track"></span></label>
          </div>
        ` : ''}
        <button type="button" class="setting-row" id="sec-auto">
          <div class="setting-left">
            <div class="setting-icon" style="background:rgba(0,122,255,0.12);color:#007AFF;">${Icons.clock(17)}</div>
            <div>
              <div class="setting-title">${escapeHtml(L('Tự khóa', 'Auto-lock'))}</div>
              <div class="setting-sub">${escapeHtml(L('Khi chuyển sang ứng dụng khác hoặc tắt màn hình', 'When you switch apps or the screen turns off'))}</div>
            </div>
          </div>
          <div class="setting-right"><span>${escapeHtml(autoLockLabel(cfg.autoLock || 0))}</span>${Icons.chevronRight(15)}</div>
        </button>
        <button type="button" class="setting-row" id="sec-lock-now">
          <div class="setting-left">
            <div class="setting-icon" style="background:rgba(88,86,214,0.12);color:#4F46E5;">${Icons.lock(17)}</div>
            <div class="setting-title">${escapeHtml(L('Khóa ngay', 'Lock now'))}</div>
          </div>
          <div class="setting-right">${Icons.chevronRight(15)}</div>
        </button>
        <button type="button" class="setting-row" id="sec-change">
          <div class="setting-left">
            <div class="setting-icon" style="background:rgba(245,158,11,0.13);color:#D97706;">${Icons.edit(17)}</div>
            <div class="setting-title">${escapeHtml(L('Đổi mã', 'Change passcode'))}</div>
          </div>
          <div class="setting-right">${Icons.chevronRight(15)}</div>
        </button>
        <button type="button" class="setting-row" id="sec-off">
          <div class="setting-left">
            <div class="setting-icon" style="background:rgba(255,59,48,0.11);color:#DC2626;">${Icons.close(17)}</div>
            <div class="setting-title" style="color:var(--danger);">${escapeHtml(L('Tắt khóa ứng dụng', 'Turn off app lock'))}</div>
          </div>
          <div class="setting-right">${Icons.chevronRight(15)}</div>
        </button>
      </div>
      <div class="info-callout">${escapeHtml(L(
        'Khi bật khóa, màn hình luôn được che kín ngay lập tức trong chế độ đa nhiệm (App Switcher) và tự khóa khi đóng ứng dụng. Dữ liệu trong bộ nhớ trình duyệt không được mã hóa.',
        'When enabled, your screen is always hidden immediately in the App Switcher and locks when the app is closed. Data in browser storage is not encrypted.'
      ))}</div>
    `,
    onMount(backdrop, close) {
      const bioToggle = backdrop.querySelector('#sec-bio');
      bioToggle?.addEventListener('change', () => {
        if (bioToggle.checked) {
          // Keep this inside the tap handler so Safari allows the Face ID prompt
          enrollBiometric().then((id) => {
            const c = loadConfig();
            if (!c) return;
            c.bio = { id, createdAt: Date.now() };
            saveConfig(c);
            showToast(L(`Đã bật ${biometricLabel()}`, `${biometricLabel()} enabled`), 'success');
            onChanged?.();
          }).catch((err) => {
            bioToggle.checked = false;
            showToast(err?.name === 'NotAllowedError'
              ? L('Đã hủy hoặc thiết bị từ chối', 'Cancelled or refused by the device')
              : (err?.message || 'WebAuthn error'), 'error');
          });
        } else {
          const c = loadConfig();
          if (c) {
            c.bio = null;
            saveConfig(c);
            showToast(L(`Đã tắt ${biometricLabel()}`, `${biometricLabel()} disabled`));
            onChanged?.();
          }
        }
      });

      backdrop.querySelector('#sec-auto').addEventListener('click', () => {
        close();
        setTimeout(() => {
          const current = loadConfig()?.autoLock || 0;
          openActionSheet(L('Tự khóa', 'Auto-lock'), [AUTO_LOCK_OPTIONS.map((o) => ({
            label: (getLang() === 'vi' ? o.vi : o.en) + (o.ms === current ? '  ✓' : ''),
            icon: Icons.clock(17),
            onClick: () => {
              const c = loadConfig();
              if (!c) return;
              c.autoLock = o.ms;
              saveConfig(c);
              onChanged?.();
              setTimeout(() => openSecuritySheet(onChanged), 320);
            },
          }))]);
        }, 320);
      });

      backdrop.querySelector('#sec-lock-now').addEventListener('click', () => {
        close();
        setTimeout(lockNow, 200);
      });

      backdrop.querySelector('#sec-change').addEventListener('click', async () => {
        close();
        await new Promise((r) => setTimeout(r, 320));
        if (!(await requireCurrentPin(L('Đổi mã', 'Change passcode')))) return;
        await new Promise((r) => setTimeout(r, 320));
        const pin = await promptNewPin();
        if (!pin) return;
        saveConfig(await buildPinConfig(pin, loadConfig()));
        showToast(L('Đã đổi mã', 'Passcode changed'), 'success');
        onChanged?.();
      });

      backdrop.querySelector('#sec-off').addEventListener('click', async () => {
        close();
        await new Promise((r) => setTimeout(r, 320));
        if (!(await requireCurrentPin(L('Tắt khóa ứng dụng', 'Turn off app lock')))) return;
        saveConfig(null);
        clearFailures();
        saveSession(null);
        hidePrivacyShield();
        showToast(L('Đã tắt khóa ứng dụng', 'App lock turned off'), 'success');
        onChanged?.();
      });
    },
  });
}
