/**
 * RMHome Admin Authentication (Firebase Authentication via REST)
 * - ล็อกอินด้วยอีเมล/รหัสผ่านผ่านระบบของ Google (รหัสผ่านไม่ถูกเก็บในโค้ดหรือฐานข้อมูลของเรา)
 * - สิทธิ์แอดมินตรวจจาก /admins/{uid} ในฐานข้อมูล ซึ่งถูกบังคับด้วย Firebase Rules ฝั่งเซิร์ฟเวอร์
 * - Session เก็บใน sessionStorage เท่านั้น (ปิดเบราว์เซอร์ = ออกจากระบบ)
 */
(function () {
  const SESSION_KEY = 'rm_auth_session';
  const cfg = window.RM_FIREBASE_CONFIG || {};
  const API_KEY = cfg.apiKey || '';
  const DB_URL = String(cfg.databaseURL || '').replace(/\/+$/, '');
  const ID_BASE = 'https://identitytoolkit.googleapis.com/v1';
  const TOKEN_URL = 'https://securetoken.googleapis.com/v1/token';

  let _session = null;
  let _refreshPromise = null;

  function isConfigured() {
    return Boolean(API_KEY && !API_KEY.startsWith('PASTE_') && DB_URL);
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      _session = raw ? JSON.parse(raw) : null;
    } catch (e) {
      _session = null;
    }
    return _session;
  }

  function saveSession(s) {
    _session = s;
    try {
      if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch (e) {}
  }

  const ERROR_TEXT = {
    EMAIL_NOT_FOUND: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง',
    INVALID_PASSWORD: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง',
    INVALID_LOGIN_CREDENTIALS: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง',
    INVALID_EMAIL: 'รูปแบบอีเมลไม่ถูกต้อง',
    USER_DISABLED: 'บัญชีนี้ถูกระงับการใช้งาน',
    TOO_MANY_ATTEMPTS_TRY_LATER: 'ลองผิดหลายครั้งเกินไป ระบบล็อกชั่วคราว กรุณารอสักครู่แล้วลองใหม่',
    EMAIL_EXISTS: 'อีเมลนี้มีบัญชีอยู่แล้ว',
    OPERATION_NOT_ALLOWED: 'ยังไม่ได้เปิดใช้การล็อกอินด้วยอีเมลใน Firebase Console',
    WEAK_PASSWORD: 'รหัสผ่านต้องยาวอย่างน้อย 6 ตัวอักษร',
    CREDENTIAL_TOO_OLD_LOGIN_AGAIN: 'กรุณาออกจากระบบแล้วล็อกอินใหม่ก่อนเปลี่ยนรหัสผ่าน',
    TOKEN_EXPIRED: 'เซสชันหมดอายุ กรุณาล็อกอินใหม่',
    INVALID_ID_TOKEN: 'เซสชันหมดอายุ กรุณาล็อกอินใหม่',
    API_KEY_INVALID: 'ค่า apiKey ใน js/firebase-config.js ไม่ถูกต้อง'
  };

  function toError(code) {
    const key = String(code || '').split(' ')[0].split(':')[0].trim();
    const err = new Error(ERROR_TEXT[key] || ('เกิดข้อผิดพลาด: ' + (code || 'unknown')));
    err.code = key;
    return err;
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw toError(data && data.error && data.error.message);
    return data;
  }

  function sessionFromAuthResponse(d, prev) {
    return {
      uid: d.localId || d.user_id || (prev && prev.uid),
      email: (d.email || (prev && prev.email) || '').toLowerCase(),
      idToken: d.idToken || d.id_token,
      refreshToken: d.refreshToken || d.refresh_token,
      expiresAt: Date.now() + (parseInt(d.expiresIn || d.expires_in || '3600', 10) * 1000)
    };
  }

  async function refreshNow() {
    if (!_session || !_session.refreshToken) throw toError('TOKEN_EXPIRED');
    if (_refreshPromise) return _refreshPromise;
    _refreshPromise = (async () => {
      const res = await fetch(`${TOKEN_URL}?key=${encodeURIComponent(API_KEY)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(_session.refreshToken)}`
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        saveSession(null);
        throw toError(data && data.error && data.error.message);
      }
      saveSession(sessionFromAuthResponse(data, _session));
      return _session.idToken;
    })();
    try {
      return await _refreshPromise;
    } finally {
      _refreshPromise = null;
    }
  }

  async function dbRequest(path, method, body) {
    const token = await RMAuth.getToken();
    if (!token) throw toError('TOKEN_EXPIRED');
    const sep = path.includes('?') ? '&' : '?';
    const res = await fetch(`${DB_URL}/${path}${sep}auth=${encodeURIComponent(token)}`, {
      method: method || 'GET',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (res.status === 401 || res.status === 403) {
      const err = new Error('ไม่มีสิทธิ์ดำเนินการนี้');
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
    if (!res.ok) throw new Error('เชื่อมต่อฐานข้อมูลไม่สำเร็จ (' + res.status + ')');
    return res.json().catch(() => null);
  }

  function normalizeProfile(uid, rec, email) {
    if (!rec || typeof rec !== 'object') return null;
    const role = rec.role === 'master' ? 'master' : 'admin';
    return {
      uid,
      email: rec.email || email || '',
      username: rec.email || email || '',
      name: rec.name || '',
      role,
      title: rec.title || (role === 'master' ? 'ผู้ดูแลระบบหลัก' : 'แอดมิน'),
      isMaster: role === 'master',
      createdAt: rec.createdAt || ''
    };
  }

  const RMAuth = {
    isConfigured,

    hasSession() {
      return Boolean(loadSession() && _session.refreshToken);
    },

    getSession() {
      return _session || loadSession();
    },

    async getToken() {
      if (!_session) loadSession();
      if (!_session) return null;
      if (!_session.idToken || Date.now() > (_session.expiresAt || 0) - 120000) {
        try {
          return await refreshNow();
        } catch (e) {
          return null;
        }
      }
      return _session.idToken;
    },

    async signIn(email, password) {
      if (!isConfigured()) throw toError('API_KEY_INVALID');
      const d = await postJson(`${ID_BASE}/accounts:signInWithPassword?key=${encodeURIComponent(API_KEY)}`, {
        email: String(email || '').trim(),
        password: String(password || ''),
        returnSecureToken: true
      });
      saveSession(sessionFromAuthResponse(d));
      return _session;
    },

    signOut() {
      saveSession(null);
    },

    async sendPasswordReset(email) {
      if (!isConfigured()) throw toError('API_KEY_INVALID');
      await postJson(`${ID_BASE}/accounts:sendOobCode?key=${encodeURIComponent(API_KEY)}`, {
        requestType: 'PASSWORD_RESET',
        email: String(email || '').trim()
      });
    },

    async changeOwnPassword(newPassword) {
      const token = await RMAuth.getToken();
      if (!token) throw toError('TOKEN_EXPIRED');
      const d = await postJson(`${ID_BASE}/accounts:update?key=${encodeURIComponent(API_KEY)}`, {
        idToken: token,
        password: String(newPassword || ''),
        returnSecureToken: true
      });
      saveSession(sessionFromAuthResponse(d, _session));
    },

    // อ่านสิทธิ์ของตัวเอง หากยังไม่มีจะลองสร้างสิทธิ์ Master ครั้งแรก (Rules อนุญาตเฉพาะอีเมลเจ้าของที่กำหนดไว้)
    async fetchMyProfile() {
      const s = RMAuth.getSession();
      if (!s) return null;
      let rec = await dbRequest(`admins/${encodeURIComponent(s.uid)}.json`, 'GET');
      if (!rec) {
        try {
          await dbRequest(`admins/${encodeURIComponent(s.uid)}.json`, 'PUT', {
            email: s.email,
            name: s.email.split('@')[0],
            role: 'master',
            title: 'ผู้ดูแลระบบหลัก',
            createdAt: new Date().toISOString()
          });
          rec = await dbRequest(`admins/${encodeURIComponent(s.uid)}.json`, 'GET');
        } catch (e) {
          rec = null;
        }
      }
      return normalizeProfile(s.uid, rec, s.email);
    },

    async listAdmins() {
      const data = await dbRequest('admins.json', 'GET');
      if (!data || typeof data !== 'object') return [];
      return Object.keys(data)
        .map(uid => normalizeProfile(uid, data[uid]))
        .filter(Boolean)
        .sort((a, b) => (a.isMaster === b.isMaster ? a.email.localeCompare(b.email) : (a.isMaster ? -1 : 1)));
    },

    // สร้างบัญชีแอดมินใหม่ (เฉพาะ Master — บังคับโดย Firebase Rules)
    async createAdmin(email, password, title, makeMaster) {
      if (!isConfigured()) throw toError('API_KEY_INVALID');
      const cleanEmail = String(email || '').trim().toLowerCase();
      const d = await postJson(`${ID_BASE}/accounts:signUp?key=${encodeURIComponent(API_KEY)}`, {
        email: cleanEmail,
        password: String(password || ''),
        returnSecureToken: false
      });
      const uid = d.localId;
      await dbRequest(`admins/${encodeURIComponent(uid)}.json`, 'PUT', {
        email: cleanEmail,
        name: cleanEmail.split('@')[0],
        role: makeMaster ? 'master' : 'admin',
        title: String(title || (makeMaster ? 'ผู้ดูแลระบบหลัก' : 'แอดมินทั่วไป')).slice(0, 60),
        createdAt: new Date().toISOString()
      });
      return uid;
    },

    async removeAdmin(uid) {
      await dbRequest(`admins/${encodeURIComponent(uid)}.json`, 'DELETE');
    },

    dbRequest
  };

  loadSession();
  window.RMAuth = RMAuth;
})();
