/**
 * RMHome Cloud Sync Engine (Firebase Realtime Database)
 * ซิงค์ข้อมูลแดชบอร์ดและหน้าเว็บหลักแบบ Real-time ทั่วโลก
 * - รองรับ Empty Array ([]) และ Empty Object ({}) ไม่ให้ Firebase ลบทิ้งจนเด้งกลับค่าเริ่มต้น
 * - จัดคิวการบันทึกตามลำดับต่อ Key และกัน Poll ทับข้อมูลที่แอดมินกำลังพิมพ์/ลบ
 */

(function () {
  const CLOUD_CONFIG_KEY = 'rm_cloud_db_url';
  const DEFAULT_CLOUD_URL = 'https://rmhome-35591-default-rtdb.asia-southeast1.firebasedatabase.app';

  // URL เริ่มต้นเชื่อมต่อกับ Firebase Realtime Database ของคุณอัตโนมัติ
  let cloudDbUrl = localStorage.getItem(CLOUD_CONFIG_KEY) || DEFAULT_CLOUD_URL;

  function cleanUrl(url) {
    if (!url) return '';
    return url.trim().replace(/\/+$/, '');
  }

  // Firebase RTDB ลบ [] และ {} อัตโนมัติ จึงต้องแปลงเป็น sentinel ตอนส่งขึ้น Cloud และแปลงกลับตอนดึงลง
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

  // BroadcastChannel สำหรับซิงค์ข้อมูลข้ามแท็บทันทีในเบราว์เซอร์เดียวกัน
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
  let _lastCloudError = null; // null | 'permission_denied' | 'network'
  const _dirtyKeyTs = {};
  const _pendingSaveCount = {};
  const _saveChains = {};
  let _uiBadgeUpdater = null;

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

    // ดึงข้อมูลทั้งหมดจาก Cloud Database ลงมาอัปเดตในเครื่อง
    fetchAll: async function () {
      const baseUrl = this.getUrl();
      if (!baseUrl) return null;

      const fetchStartTs = _lastLocalWriteTs;

      try {
        const res = await fetch(`${baseUrl}/rmhome.json?timeout=6s&_t=${Date.now()}`);
        if (res.status === 401 || res.status === 403) {
          setCloudError('permission_denied');
          throw new Error('Cloud permission denied (401/403)');
        }
        if (!res.ok) {
          setCloudError('network');
          throw new Error('Cloud fetch failed');
        }
        setCloudError(null);

        const rawData = await res.json();
        // หากแอดมินกำลังพิมพ์/บันทึกข้อมูลระหว่างที่ fetchAll กำลังโหลดอยู่ ห้ามทับ localStorage ด้วยข้อมูลเก่า
        if (_lastLocalWriteTs > fetchStartTs) {
          return null;
        }

        if (rawData && typeof rawData === 'object') {
          const decodedData = {};
          Object.keys(rawData).forEach(key => {
            if (rawData[key] !== undefined && rawData[key] !== null) {
              if ((_pendingSaveCount[key] || 0) > 0) return;
              if (_dirtyKeyTs[key] && _dirtyKeyTs[key] > fetchStartTs) return;

              const decoded = decodeFromCloud(rawData[key]);
              decodedData[key] = decoded;
              const val = typeof decoded === 'object' ? JSON.stringify(decoded) : String(decoded);
              try {
                originalSetItem(key, val);
              } catch (qErr) {
                console.warn(`[CloudSync] LocalStorage quota skipped for ${key}`);
              }
            }
          });
          if (typeof decodedData.rm_last_sync_timestamp === 'number') {
            _listenerLastTs = Math.max(_listenerLastTs, decodedData.rm_last_sync_timestamp);
          }
          return decodedData;
        }
      } catch (err) {
        if (!String(err && err.message).includes('permission denied')) {
          setCloudError('network');
        }
        console.warn('[CloudSync] Fetch failed, using local cache:', err);
      } finally {
        _initialFetchDone = true;
      }
      return null;
    },

    // ส่งข้อมูล 1 รายการขึ้น Cloud Database แบบเรียงคิวตาม Key (ป้องกันข้อมูลเก่าทับใหม่)
    saveItem: function (key, value) {
      const baseUrl = this.getUrl();
      if (!baseUrl) return Promise.resolve(false);

      const writeTs = markLocalWrite(key);
      _pendingSaveCount[key] = (_pendingSaveCount[key] || 0) + 1;

      const prevChain = _saveChains[key] || Promise.resolve(true);
      const nextChain = prevChain.catch(() => false).then(async () => {
        try {
          const payload = encodeForCloud(value);
          const res = await fetch(`${baseUrl}/rmhome/${key}.json`, {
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
            await fetch(`${baseUrl}/rmhome/rm_last_sync_timestamp.json`, {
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

    // ฟังการเปลี่ยนแปลงข้อมูลแบบ Real-time ข้ามทุกเครื่อง (Polling Timestamp)
    startRealtimeListener: function (callback) {
      const baseUrl = this.getUrl();
      if (!baseUrl) return;

      _listenerLastTs = Math.max(_listenerLastTs, parseInt(originalGetItem('rm_last_sync_timestamp') || '0', 10) || 0);

      setInterval(async () => {
        try {
          // หากยังมีคิวบันทึกที่กำลังส่งขึ้น Cloud ให้งดดึงทับรอบนี้
          const hasPending = Object.keys(_pendingSaveCount).some(k => _pendingSaveCount[k] > 0);
          if (hasPending) return;

          const res = await fetch(`${baseUrl}/rmhome/rm_last_sync_timestamp.json?_t=${Date.now()}`);
          if (res.status === 401 || res.status === 403) {
            setCloudError('permission_denied');
            return;
          }
          if (!res.ok) return;
          setCloudError(null);

          const cloudTs = await res.json();
          const currentLocalTs = Math.max(_listenerLastTs, _lastLocalWriteTs, parseInt(originalGetItem('rm_last_sync_timestamp') || '0', 10) || 0);

          if (cloudTs && typeof cloudTs === 'number' && cloudTs > currentLocalTs) {
            _listenerLastTs = cloudTs;
            const updatedData = await CloudSync.fetchAll();
            if (updatedData && typeof callback === 'function') {
              callback(updatedData);
            }
          }
        } catch (e) {
          // ignore network hiccups
        }
      }, 7000);
    },

    // ส่งข้อมูล local ทั้งหมดขึ้น Cloud
    pushAllLocalToCloud: async function () {
      const baseUrl = this.getUrl();
      if (!baseUrl) return false;

      const keys = [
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
        'rm_leads',
        'rm_line_webhook_url'
      ];

      const payload = {};
      keys.forEach(k => {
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
        const res = await fetch(`${baseUrl}/rmhome.json`, {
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

  // ตรวจว่าเป็นหน้าแดชบอร์ด Admin หรือไม่ (หน้าบ้าน index.html ห้ามเขียนทับข้อมูล CMS บน Cloud)
  function isAdminContext() {
    try {
      return /admin\.html/i.test(window.location.pathname) || !!document.getElementById('adminLoginScreen');
    } catch (e) {
      return false;
    }
  }

  // คีย์ที่หน้าเว็บผู้เยี่ยมชมอนุญาตให้บันทึกขึ้น Cloud ได้ (เฉพาะตอนลูกค้ากรอกฟอร์ม/รีวิว)
  const VISITOR_WRITABLE_KEYS = new Set(['rm_leads', 'rm_reviews', 'rm_last_sync_timestamp']);

  // Auto-sync Interceptor: เมื่อมีการเซฟ rm_ ใดๆ จะส่งสัญญาณข้ามแท็บและส่งขึ้น Cloud เฉพาะการแก้ไขจริง
  localStorage.setItem = function (key, value) {
    try {
      originalSetItem(key, value);
    } catch (quotaErr) {
      console.warn(`[CloudSync] LocalStorage quota skipped for ${key}, continuing Cloud DB sync.`);
    }
    if (
      key &&
      key.startsWith('rm_') &&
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
      if (CloudSync.isConnected() && key !== 'rm_last_sync_timestamp') {
        const canWriteCloud = isAdminContext() || VISITOR_WRITABLE_KEYS.has(key);
        if (!canWriteCloud) return;
        // ในหน้า Admin: รอให้ดึงข้อมูลจาก Cloud รอบแรกเสร็จก่อน เพื่อป้องกันไม่ให้เผลอทับของเดิมบน Cloud
        if (isAdminContext() && !_initialFetchDone && key !== 'rm_leads') return;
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
      if (_lastCloudError === 'permission_denied') {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#dc2626; font-weight:700;">🔴 Cloud DB ไม่มีสิทธิ์เข้าถึง (Rules หมดอายุ 401)</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>🔴 Cloud DB (401)</span>';
      } else if (_lastCloudError === 'network') {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#d97706; font-weight:700;">🟠 ขัดข้องชั่วคราว (เช็กเน็ต/Firebase)</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>🟠 Cloud DB ขัดข้อง</span>';
      } else {
        if (cloudDbStatusBadge) cloudDbStatusBadge.innerHTML = '<span style="color:#16a34a; font-weight:700;">🟢 เชื่อมต่อ Cloud DB สำเร็จ (ออนไลน์ทั่วโลก)</span>';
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
        btnSaveCloudDbUrl.textContent = '⏳ กำลังส่งข้อมูลขึ้น Cloud...';

        CloudSync.setUrl(val);
        const success = await CloudSync.pushAllLocalToCloud();

        btnSaveCloudDbUrl.disabled = false;
        btnSaveCloudDbUrl.textContent = '💾 บันทึกและซิงค์ข้อมูลขึ้น Cloud ทันที';
        updateBadge();

        if (success) {
          alert('🎉 ยอดเยี่ยมมากครับ! เชื่อมต่อฐานข้อมูล Cloud สำเร็จ 100%!\n\nต่อจากนี้ไม่ว่าคุณจะแก้ข้อความหรือเพิ่มผลงานอะไรในแดชบอร์ด ข้อมูลจะเด้งไปแสดงผลบนมือถือและคอมของลูกค้าทุกคนในโลกทันทีครับ!');
          cloudSyncModal.classList.remove('open');
        } else {
          alert('บันทึก URL เรียบร้อยแล้วครับ!\n\n⚠️ คำแนะนำ: หากยังส่งข้อมูลไม่ผ่าน ให้ตรวจสอบใน Firebase Console ว่าได้ตั้งค่า Rules เป็น "read: true, write: true" แล้วหรือยังครับ');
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
