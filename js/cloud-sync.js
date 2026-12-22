/**
 * RMHome Cloud Sync Engine (Firebase Realtime Database — Secured)
 * - หน้าเว็บหลัก (index.html) อ่านได้เฉพาะข้อมูลสาธารณะ (PUBLIC_KEYS) และส่งข้อมูลลูกค้า/รีวิวผ่าน dropbox แบบเขียนได้อย่างเดียว (lead_inbox / review_inbox)
 * - หน้าแอดมิน (admin.html) ต้องแนบ Firebase Auth ID Token ทุกครั้งในการอ่านข้อมูลลูกค้าและการแก้ไขข้อมูล
 * - ไม่ซิงค์ rm_admin_users หรือรหัสผ่านใดๆ ขึ้นฐานข้อมูลอีกต่อไป
 */

(function () {
  const CLOUD_CONFIG_KEY = 'rm_cloud_db_url';
  const cfg = window.RM_FIREBASE_CONFIG || {};
  const DEFAULT_CLOUD_URL = cfg.databaseURL || 'https://rmhome-35591-default-rtdb.asia-southeast1.firebasedatabase.app';

  const PUBLIC_KEYS = [
    'rm_company_highlights',
    'rm_portfolio_items',
    'rm_reviews',
    'rm_services',
    'rm_standards',
    'rm_tiktok_clips',
    'rm_why_us',
    'rm_workflow',
    'rm_site_info',
    'rm_calculator_settings',
    'rm_service_areas',
    'rm_last_sync_timestamp'
  ];

  const ADMIN_ONLY_KEYS = [
    'rm_leads',
    'rm_line_webhook_url'
  ];

  const ALL_SYNC_KEYS = PUBLIC_KEYS.concat(ADMIN_ONLY_KEYS);

  let cloudDbUrl = localStorage.getItem(CLOUD_CONFIG_KEY) || DEFAULT_CLOUD_URL;

  function cleanUrl(url) {
    if (!url) return '';
    return url.trim().replace(/\/+$/, '');
  }

  function encodeForCloud(value) {
    if (Array.isArray(value)) {
      if (value.length === 0) return { __rm_empty_array: true };
      return value.map(encodeForCloud);
    }
    if (value && typeof value === 'object') {
      if (Object.keys(value).length === 0) return { __rm_empty_obj: true };
      const cloned = {};
      Object.keys(value).forEach(k => {
        cloned[k] = encodeForCloud(value[k]);
      });
      return cloned;
    }
    return value;
  }

  function decodeFromCloud(value) {
    if (value && typeof value === 'object') {
      if (value.__rm_empty_array === true) return [];
      if (value.__rm_empty_obj === true) return {};
      if (Array.isArray(value)) return value.map(decodeFromCloud);
      const out = {};
      Object.keys(value).forEach(k => {
        out[k] = decodeFromCloud(value[k]);
      });
      return out;
    }
    return value;
  }

  let _bc = null;
  try {
    _bc = new BroadcastChannel('rmhome_sync');
  } catch (e) {}

  function broadcastUpdate(key) {
    try {
      if (_bc) _bc.postMessage({ key, ts: Date.now() });
    } catch (e) {}
  }

  const originalGetItem = localStorage.getItem.bind(localStorage);
  const originalSetItem = localStorage.setItem.bind(localStorage);

  let _initialFetchDone = false;
  let _lastLocalWriteTs = parseInt(originalGetItem('rm_last_sync_timestamp') || '0', 10) || 0;
  let _listenerLastTs = _lastLocalWriteTs;
  let _lastCloudError = null; // null | 'permission_denied' | 'network' | 'auth_required'
  const _dirtyKeyTs = {};
  const _pendingSaveCount = {};
  const _saveChains = {};
  let _uiBadgeUpdater = null;
  let _realtimeTimer = null;
  let _sseSources = [];
  let _realtimeCallback = null;
  let _visibilityBound = false;
  let _syncInFlight = false;

  function closeSseStreams() {
    _sseSources.forEach(es => {
      try { es.close(); } catch (e) {}
    });
    _sseSources = [];
  }

  function isAdminContext() {
    try {
      return /admin\.html/i.test(window.location.pathname) || !!document.getElementById('adminLoginScreen');
    } catch (e) {
      return false;
    }
  }

  async function getAuthToken() {
    if (!isAdminContext()) return null;
    if (window.RMAuth && typeof window.RMAuth.getToken === 'function') {
      return await window.RMAuth.getToken();
    }
    return null;
  }

  function appendQuery(url, params) {
    const qs = Object.keys(params)
      .filter(k => params[k] !== null && params[k] !== undefined && params[k] !== '')
      .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
      .join('&');
    if (!qs) return url;
    return url + (url.includes('?') ? '&' : '?') + qs;
  }

  function markLocalWrite(key) {
    const now = Math.max(Date.now(), _lastLocalWriteTs + 1);
    _lastLocalWriteTs = now;
    _listenerLastTs = Math.max(_listenerLastTs, now);
    if (key) _dirtyKeyTs[key] = now;
    try {
      originalSetItem('rm_last_sync_timestamp', String(now));
    } catch (e) {}
    return now;
  }

  function setCloudError(errType) {
    if (_lastCloudError !== errType) {
      _lastCloudError = errType;
      if (typeof _uiBadgeUpdater === 'function') _uiBadgeUpdater();
    }
  }

  async function fetchSingleKey(baseUrl, key, token) {
    const url = appendQuery(`${baseUrl}/rmhome/${key}.json`, {
      auth: token,
      _t: Date.now()
    });
    const res = await fetch(url);
    if (res.status === 401 || res.status === 403) {
      return { key, status: 'denied', value: null };
    }
    if (!res.ok) {
      return { key, status: 'error', value: null };
    }
    const raw = await res.json();
    return { key, status: 'ok', value: raw };
  }

  // Admin: ย้ายข้อมูลลูกค้าใหม่จาก /lead_inbox และรีวิวใหม่จาก /review_inbox เข้าสู่รายการหลักแล้วลบออกจาก inbox
  async function drainInbox(baseUrl, token, inboxPath, targetKey, idPrefix) {
    try {
      const res = await fetch(appendQuery(`${baseUrl}/${inboxPath}.json`, { auth: token, _t: Date.now() }));
      if (!res.ok) return false;
      const inboxObj = await res.json();
      if (!inboxObj || typeof inboxObj !== 'object') return false;

      const pushIds = Object.keys(inboxObj);
      if (pushIds.length === 0) return false;

      // อ่านรายการหลักล่าสุดจาก Firebase โดยตรง (ไม่พึ่ง localStorage อย่างเดียว กันชนกันเมื่อเปิดหลายแท็บ)
      let existing = [];
      const cloudRes = await fetchSingleKey(baseUrl, targetKey, token);
      if (cloudRes.status === 'ok' && cloudRes.value !== null && cloudRes.value !== undefined) {
        const decoded = decodeFromCloud(cloudRes.value);
        if (Array.isArray(decoded)) existing = decoded;
      } else {
        try {
          const raw = originalGetItem(targetKey);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) existing = parsed;
          }
        } catch (e) {}
      }

      const existingIds = new Set(existing.map(item => item && item.id).filter(Boolean));
      const newItems = [];

      pushIds.forEach(pid => {
        const entry = inboxObj[pid];
        if (!entry || typeof entry !== 'object') return;
        const itemId = entry.id || `${idPrefix}_${pid}`;
        if (existingIds.has(itemId)) return;
        existingIds.add(itemId);
        newItems.push({ ...entry, id: itemId });
      });

      let savedOk = true;
      if (newItems.length > 0) {
        newItems.sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
        const merged = newItems.concat(existing);
        savedOk = await CloudSync.saveItem(targetKey, merged);
        if (savedOk) {
          try {
            originalSetItem(targetKey, JSON.stringify(merged));
          } catch (e) {}
        }
      }

      // ลบออกจาก inbox เฉพาะเมื่อบันทึกลงรายการหลักบน Cloud สำเร็จแล้วเท่านั้น
      if (savedOk) {
        await Promise.all(pushIds.map(pid =>
          fetch(appendQuery(`${baseUrl}/${inboxPath}/${encodeURIComponent(pid)}.json`, { auth: token }), {
            method: 'DELETE'
          }).catch(() => {})
        ));
      }

      return savedOk && newItems.length > 0;
    } catch (e) {
      return false;
    }
  }

  const CloudSync = {
    getUrl: function () {
      return cleanUrl(cloudDbUrl || originalGetItem(CLOUD_CONFIG_KEY) || DEFAULT_CLOUD_URL);
    },

    setUrl: function (url) {
      cloudDbUrl = cleanUrl(url) || DEFAULT_CLOUD_URL;
      originalSetItem(CLOUD_CONFIG_KEY, cloudDbUrl);
    },

    isConnected: function () {
      const url = this.getUrl();
      return Boolean(url && (url.includes('firebase') || url.startsWith('http')));
    },

    getStatusError: function () {
      return _lastCloudError;
    },

    fetchAll: async function () {
      const baseUrl = this.getUrl();
      if (!baseUrl) return null;

      const adminMode = isAdminContext();
      const token = await getAuthToken();

      // ในหน้า Admin หากยังไม่ได้ล็อกอิน ให้หยุดรอจนกว่าจะล็อกอิน
      if (adminMode && !token) {
        setCloudError('auth_required');
        return null;
      }

      const fetchStartTs = _lastLocalWriteTs;
      const keysToFetch = adminMode ? ALL_SYNC_KEYS : PUBLIC_KEYS;

      try {
        const results = await Promise.all(keysToFetch.map(k => fetchSingleKey(baseUrl, k, token)));

        const anyDenied = results.some(r => r.status === 'denied');
        const allFailed = results.every(r => r.status !== 'ok');

        if (anyDenied && adminMode) {
          setCloudError('permission_denied');
        } else if (allFailed) {
          setCloudError('network');
          return null;
        } else {
          setCloudError(null);
        }

        if (_lastLocalWriteTs > fetchStartTs) {
          return null;
        }

        const decodedData = {};
        results.forEach(({ key, status, value }) => {
          if (status !== 'ok' || value === undefined || value === null) return;
          if ((_pendingSaveCount[key] || 0) > 0) return;
          if (_dirtyKeyTs[key] && _dirtyKeyTs[key] > fetchStartTs) return;

          const decoded = decodeFromCloud(value);
          decodedData[key] = decoded;
          const val = typeof decoded === 'object' ? JSON.stringify(decoded) : String(decoded);
          try {
            originalSetItem(key, val);
          } catch (qErr) {
            console.warn(`[CloudSync] LocalStorage quota skipped for ${key}`);
          }
        });

        if (typeof decodedData.rm_last_sync_timestamp === 'number') {
          _listenerLastTs = Math.max(_listenerLastTs, decodedData.rm_last_sync_timestamp);
        }

        // Admin: ดึงข้อมูลลูกค้า/รีวิวใหม่ที่ลูกค้าส่งเข้า dropbox มาเก็บในรายการหลัก
        if (adminMode && token && !anyDenied) {
          const gotLeads = await drainInbox(baseUrl, token, 'lead_inbox', 'rm_leads', 'lead');
          const gotReviews = await drainInbox(baseUrl, token, 'review_inbox', 'rm_reviews', 'rev');
          if (gotLeads) {
            try { decodedData.rm_leads = JSON.parse(originalGetItem('rm_leads') || '[]'); } catch (e) {}
          }
          if (gotReviews) {
            try { decodedData.rm_reviews = JSON.parse(originalGetItem('rm_reviews') || '[]'); } catch (e) {}
          }
        }

        return decodedData;
      } catch (err) {
        setCloudError('network');
        console.warn('[CloudSync] Fetch failed, using local cache:', err);
        return null;
      } finally {
        _initialFetchDone = true;
      }
    },

    // ส่งข้อมูล 1 รายการขึ้น Cloud Database (เฉพาะ Admin ที่ล็อกอินแล้วเท่านั้น)
    saveItem: function (key, value) {
      const baseUrl = this.getUrl();
      if (!baseUrl) return Promise.resolve(false);
      if (key === 'rm_admin_users') return Promise.resolve(false);
      if (!isAdminContext()) return Promise.resolve(false);

      const writeTs = markLocalWrite(key);
      _pendingSaveCount[key] = (_pendingSaveCount[key] || 0) + 1;

      const prevChain = _saveChains[key] || Promise.resolve(true);
      const nextChain = prevChain.catch(() => false).then(async () => {
        try {
          const token = await getAuthToken();
          if (!token) {
            setCloudError('auth_required');
            return false;
          }

          const payload = encodeForCloud(value);
          const res = await fetch(appendQuery(`${baseUrl}/rmhome/${key}.json`, { auth: token }), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          if (res.status === 401 || res.status === 403) {
            setCloudError('permission_denied');
            return false;
          }
          if (!res.ok) {
            setCloudError('network');
            return false;
          }
          setCloudError(null);

          if (key !== 'rm_last_sync_timestamp') {
            const syncNow = Math.max(Date.now(), writeTs);
            _listenerLastTs = Math.max(_listenerLastTs, syncNow);
            try {
              originalSetItem('rm_last_sync_timestamp', String(syncNow));
            } catch (e) {}
            await fetch(appendQuery(`${baseUrl}/rmhome/rm_last_sync_timestamp.json`, { auth: token }), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(syncNow)
            });
          }
          return true;
        } catch (err) {
          setCloudError('network');
          console.warn(`[CloudSync] Save failed for ${key}:`, err);
          return false;
        } finally {
          _pendingSaveCount[key] = Math.max(0, (_pendingSaveCount[key] || 1) - 1);
        }
      });

      _saveChains[key] = nextChain;
      return nextChain;
    },

    // หน้าเว็บลูกค้า: ส่งข้อมูลติดต่อเข้า dropbox แบบเขียนได้อย่างเดียว (อ่าน/ลบของคนอื่นไม่ได้)
    submitPublicLead: async function (leadObj) {
      const baseUrl = this.getUrl();
      if (!baseUrl || !leadObj) return false;
      try {
        const safePayload = {
          id: String(leadObj.id || ('lead_' + Date.now())).slice(0, 64),
          name: String(leadObj.name || '').slice(0, 120),
          phone: String(leadObj.phone || '').slice(0, 40),
          location: String(leadObj.location || '').slice(0, 120),
          budget: String(leadObj.budget || '').slice(0, 120),
          message: String(leadObj.message || '').slice(0, 1000),
          status: 'new',
          time: String(leadObj.time || '').slice(0, 80),
          createdAt: String(leadObj.createdAt || new Date().toISOString()).slice(0, 40)
        };
        const res = await fetch(`${baseUrl}/lead_inbox.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(safePayload)
        });
        return res.ok;
      } catch (e) {
        return false;
      }
    },

    // หน้าเว็บลูกค้า: ส่งรีวิวเข้า dropbox แบบเขียนได้อย่างเดียว (แก้ไข/ลบรีวิวเดิมไม่ได้)
    submitPublicReview: async function (reviewObj) {
      const baseUrl = this.getUrl();
      if (!baseUrl || !reviewObj) return false;
      try {
        const safePayload = {
          id: String(reviewObj.id || ('rev_' + Date.now())).slice(0, 64),
          name: String(reviewObj.name || '').slice(0, 120),
          role: String(reviewObj.role || 'ลูกค้าสร้างบ้าน RM HOME').slice(0, 120),
          image: String(reviewObj.image || '').slice(0, 250000),
          text: String(reviewObj.text || '').slice(0, 2000),
          rating: Math.min(5, Math.max(1, parseInt(reviewObj.rating, 10) || 5)),
          createdAt: String(reviewObj.createdAt || new Date().toISOString()).slice(0, 40)
        };
        const res = await fetch(`${baseUrl}/review_inbox.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(safePayload)
        });
        return res.ok;
      } catch (e) {
        return false;
      }
    },

    stopRealtimeListener: function () {
      if (_realtimeTimer) {
        clearInterval(_realtimeTimer);
        _realtimeTimer = null;
      }
      closeSseStreams();
      _realtimeCallback = null;
    },

    // ฟังการเปลี่ยนแปลงข้อมูลแบบ Real-time ทันที (Firebase SSE <250ms + Fallback Poll 3 วิ + Focus Sync)
    startRealtimeListener: function (callback) {
      const baseUrl = this.getUrl();
      if (!baseUrl) return;
      CloudSync.stopRealtimeListener();
      _realtimeCallback = callback;

      _listenerLastTs = Math.max(_listenerLastTs, parseInt(originalGetItem('rm_last_sync_timestamp') || '0', 10) || 0);

      async function checkForUpdates(forceInboxOnly) {
        if (_syncInFlight) return;
        const hasPending = Object.keys(_pendingSaveCount).some(k => _pendingSaveCount[k] > 0);
        if (hasPending) return;

        _syncInFlight = true;
        try {
          const adminMode = isAdminContext();
          const token = await getAuthToken();
          if (adminMode && !token) return;

          let inboxUpdated = false;
          if (adminMode && token) {
            const gotLeads = await drainInbox(baseUrl, token, 'lead_inbox', 'rm_leads', 'lead');
            const gotReviews = await drainInbox(baseUrl, token, 'review_inbox', 'rm_reviews', 'rev');
            inboxUpdated = gotLeads || gotReviews;
          }

          if (forceInboxOnly) {
            if (inboxUpdated && typeof _realtimeCallback === 'function') {
              _realtimeCallback({ rm_leads: true, rm_reviews: true });
            }
            return;
          }

          const res = await fetch(appendQuery(`${baseUrl}/rmhome/rm_last_sync_timestamp.json`, {
            auth: token,
            _t: Date.now()
          }));
          if (res.status === 401 || res.status === 403) {
            setCloudError('permission_denied');
            return;
          }
          if (!res.ok) return;
          setCloudError(null);

          const cloudTs = await res.json();
          const currentLocalTs = Math.max(_listenerLastTs, _lastLocalWriteTs, parseInt(originalGetItem('rm_last_sync_timestamp') || '0', 10) || 0);

          if ((cloudTs && typeof cloudTs === 'number' && cloudTs > currentLocalTs) || inboxUpdated) {
            if (cloudTs && typeof cloudTs === 'number') _listenerLastTs = Math.max(_listenerLastTs, cloudTs);
            const updatedData = await CloudSync.fetchAll();
            if ((updatedData || inboxUpdated) && typeof _realtimeCallback === 'function') {
              _realtimeCallback(updatedData);
            }
          }
        } catch (e) {
          // ignore network hiccups
        } finally {
          _syncInFlight = false;
        }
      }

      // 1) เปิด Firebase SSE Stream สำหรับการแจ้งเตือนแบบทันที (<250ms)
      async function openSseStreams() {
        if (typeof EventSource === 'undefined') return;
        closeSseStreams();

        const adminMode = isAdminContext();
        const token = await getAuthToken();
        if (adminMode && !token) return;

        const addStream = (path, onChange) => {
          try {
            const url = appendQuery(`${baseUrl}/${path}`, { auth: token });
            const es = new EventSource(url);
            let initialized = false;
            const handleEvent = (ev) => {
              if (!initialized) {
                initialized = true;
                return;
              }
              onChange(ev);
            };
            es.addEventListener('put', handleEvent);
            es.addEventListener('patch', handleEvent);
            es.onerror = () => {
              // ปิด stream ที่หลุด ให้ fallback poll ทำงานต่อโดยไม่ค้าง error
              try { es.close(); } catch (e) {}
            };
            _sseSources.push(es);
          } catch (e) {}
        };

        // สตรีม timestamp สำหรับทุกการแก้เนื้อหาหน้าเว็บ (ทั้งลูกค้าและแอดมิน)
        addStream('rmhome/rm_last_sync_timestamp.json', () => checkForUpdates(false));

        // สำหรับ Admin: สตรีมกล่องรับข้อมูลลูกค้าและรีวิวใหม่แบบทันที
        if (adminMode && token) {
          addStream('lead_inbox.json', () => checkForUpdates(true));
          addStream('review_inbox.json', () => checkForUpdates(true));
        }
      }

      openSseStreams();

      // 2) Fallback Poll ทุก 3 วินาที (พักเมื่อพับแท็บเพื่อไม่เปลืองแบต/เน็ต)
      _realtimeTimer = setInterval(() => {
        if (document.hidden) return;
        checkForUpdates(false);
      }, 3000);

      // 3) รีเฟรชทันทีเมื่อสลับกลับมาเปิดแท็บ
      if (!_visibilityBound) {
        _visibilityBound = true;
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && _realtimeCallback) {
            checkForUpdates(false);
          }
        });
        window.addEventListener('focus', () => {
          if (_realtimeCallback) {
            checkForUpdates(false);
          }
        });
      }
    },

    pushAllLocalToCloud: async function () {
      const baseUrl = this.getUrl();
      if (!baseUrl || !isAdminContext()) return false;

      const token = await getAuthToken();
      if (!token) {
        setCloudError('auth_required');
        return false;
      }

      const payload = {};
      ALL_SYNC_KEYS.forEach(k => {
        if (k === 'rm_last_sync_timestamp') return;
        const raw = originalGetItem(k);
        if (raw !== null && raw !== undefined && raw !== '') {
          try {
            payload[k] = encodeForCloud(JSON.parse(raw));
          } catch (e) {
            payload[k] = raw;
          }
        }
      });

      const now = markLocalWrite(null);
      payload.rm_last_sync_timestamp = now;

      try {
        const res = await fetch(appendQuery(`${baseUrl}/rmhome.json`, { auth: token }), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.status === 401 || res.status === 403) {
          setCloudError('permission_denied');
          return false;
        }
        if (res.ok) {
          setCloudError(null);
          try {
            originalSetItem('rm_last_sync_timestamp', String(now));
          } catch (e) {}
        }
        return res.ok;
      } catch (err) {
        setCloudError('network');
        console.error('[CloudSync] pushAllLocalToCloud error:', err);
        return false;
      }
    },

    syncAll: function () {
      return CloudSync.pushAllLocalToCloud();
    },

    onUpdate: function (callback) {
      try {
        const bc = new BroadcastChannel('rmhome_sync');
        bc.onmessage = function (e) {
          if (typeof callback === 'function') callback(e.data);
        };
      } catch (e) {}
    }
  };

  // Auto-sync Interceptor: ส่งขึ้น Cloud เฉพาะจากหน้า Admin ที่ล็อกอินแล้ว และห้ามซิงค์ rm_admin_users
  localStorage.setItem = function (key, value) {
    try {
      originalSetItem(key, value);
    } catch (quotaErr) {
      console.warn(`[CloudSync] LocalStorage quota skipped for ${key}, continuing Cloud DB sync.`);
    }
    if (
      key &&
      key.startsWith('rm_') &&
      key !== 'rm_admin_users' &&
      !key.includes('session') &&
      !key.includes('cloud_db') &&
      !key.includes('page_views') &&
      !key.includes('sessions') &&
      !key.includes('deploy_clean')
    ) {
      if (key !== 'rm_last_sync_timestamp') {
        markLocalWrite(key);
      }
      broadcastUpdate(key);
      if (CloudSync.isConnected() && key !== 'rm_last_sync_timestamp' && isAdminContext()) {
        if (!_initialFetchDone && key !== 'rm_leads') return;
        try {
          const parsed = JSON.parse(value);
          CloudSync.saveItem(key, parsed);
        } catch (e) {
          CloudSync.saveItem(key, value);
        }
      }
    }
  };

  // Cloud Sync Admin Modal UI Wiring
  function setupAdminCloudSyncUI() {
    const btnCloudSync = document.getElementById('btnCloudSync');
    const cloudSyncModal = document.getElementById('cloudSyncModal');
    const closeCloudSyncModal = document.getElementById('closeCloudSyncModal');
    const cloudDbUrlInput = document.getElementById('cloudDbUrlInput');
    const btnSaveCloudDbUrl = document.getElementById('btnSaveCloudDbUrl');
    const cloudDbStatusBadge = document.getElementById('cloudDbStatusBadge');

    function updateBadge() {
      if (!cloudDbStatusBadge && !btnCloudSync) return;
      if (!CloudSync.isConnected()) {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#ca8a04; font-weight:600;">🟡 ยังไม่ได้เชื่อมต่อ Cloud</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>☁️ ตั้งค่า Cloud DB</span>';
        return;
      }
      if (_lastCloudError === 'auth_required') {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#ca8a04; font-weight:700;">🔒 รอการเข้าสู่ระบบแอดมิน</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>🔒 Cloud DB (รอล็อกอิน)</span>';
      } else if (_lastCloudError === 'permission_denied') {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#dc2626; font-weight:700;">🔴 ไม่มีสิทธิ์เข้าถึง Cloud DB (ตรวจสอบ Firebase Rules / สิทธิ์แอดมิน)</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>🔴 Cloud DB (401)</span>';
      } else if (_lastCloudError === 'network') {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#d97706; font-weight:700;">🟠 ขัดข้องชั่วคราว (เช็กเน็ต/Firebase)</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>🟠 Cloud DB ขัดข้อง</span>';
      } else {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#16a34a; font-weight:700;">🟢 เชื่อมต่อ Cloud DB สำเร็จ (ระบบป้องกันความปลอดภัยทำงานอยู่)</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>🟢 Cloud DB ทำงานอยู่</span>';
      }
    }

    _uiBadgeUpdater = updateBadge;

    if (btnCloudSync && cloudSyncModal) {
      updateBadge();
      btnCloudSync.onclick = function () {
        if (cloudDbUrlInput) cloudDbUrlInput.value = CloudSync.getUrl();
        cloudSyncModal.classList.add('open');
        updateBadge();
      };
    }

    if (closeCloudSyncModal && cloudSyncModal) {
      closeCloudSyncModal.onclick = function () {
        cloudSyncModal.classList.remove('open');
      };
      cloudSyncModal.addEventListener('click', function (e) {
        if (e.target === cloudSyncModal) cloudSyncModal.classList.remove('open');
      });
    }

    if (btnSaveCloudDbUrl && cloudDbUrlInput) {
      btnSaveCloudDbUrl.onclick = async function () {
        const val = cloudDbUrlInput.value.trim();
        if (!val) {
          alert('กรุณากรอก Firebase Realtime Database URL ก่อนครับ');
          return;
        }

        btnSaveCloudDbUrl.disabled = true;
        btnSaveCloudDbUrl.textContent = 'กำลังส่งข้อมูลขึ้น Cloud...';

        CloudSync.setUrl(val);
        const success = await CloudSync.pushAllLocalToCloud();

        btnSaveCloudDbUrl.disabled = false;
        btnSaveCloudDbUrl.textContent = 'บันทึกและซิงค์ข้อมูลขึ้น Cloud ทันที';
        updateBadge();

        if (success) {
          alert('เชื่อมต่อและซิงค์ฐานข้อมูล Cloud สำเร็จแล้ว');
          cloudSyncModal.classList.remove('open');
        } else {
          alert('บันทึก URL แล้ว แต่ยังซิงค์ไม่ผ่าน กรุณาตรวจสอบว่าล็อกอินด้วยบัญชีแอดมินและตั้งค่า Firebase Rules เรียบร้อยแล้ว');
          cloudSyncModal.classList.remove('open');
        }
      };
    }
  }

  window.CloudSync = CloudSync;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupAdminCloudSyncUI);
  } else {
    setupAdminCloudSyncUI();
  }
})();
