/**
 * RMHome Cloud Sync Engine (Firebase Realtime Database)
 * ซิงค์ข้อมูลแดชบอร์ดและหน้าเว็บหลักแบบ Real-time ทั่วโลก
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

  const CloudSync = {
    getUrl: function () {
      return cleanUrl(cloudDbUrl || localStorage.getItem(CLOUD_CONFIG_KEY) || DEFAULT_CLOUD_URL);
    },

    setUrl: function (url) {
      cloudDbUrl = cleanUrl(url) || DEFAULT_CLOUD_URL;
      localStorage.setItem(CLOUD_CONFIG_KEY, cloudDbUrl);
    },

    isConnected: function () {
      const url = this.getUrl();
      return Boolean(url && (url.includes('firebase') || url.startsWith('http')));
    },

    // ดึงข้อมูลทั้งหมดจาก Cloud Database ลงมาอัปเดตในเครื่อง
    fetchAll: async function () {
      const baseUrl = this.getUrl();
      if (!baseUrl) return null;

      try {
        const res = await fetch(`${baseUrl}/rmhome.json?timeout=6s&_t=${Date.now()}`);
        if (!res.ok) throw new Error('Cloud fetch failed');
        const data = await res.json();
        if (data && typeof data === 'object') {
          Object.keys(data).forEach(key => {
            if (data[key] !== undefined && data[key] !== null) {
              const val = typeof data[key] === 'object' ? JSON.stringify(data[key]) : String(data[key]);
              try {
                originalSetItem(key, val);
              } catch (qErr) {
                console.warn(`[CloudSync] LocalStorage quota skipped for ${key}`);
              }
            }
          });
          return data;
        }
      } catch (err) {
        console.warn('[CloudSync] Fetch failed, using local cache:', err);
      } finally {
        _initialFetchDone = true;
      }
      return null;
    },

    // ส่งข้อมูล 1 รายการขึ้น Cloud Database
    saveItem: async function (key, value) {
      const baseUrl = this.getUrl();
      if (!baseUrl) return false;

      try {
        const res = await fetch(`${baseUrl}/rmhome/${key}.json`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(value)
        });
        if (!res.ok) return false;

        // อัปเดต timestamp กลางหลังจากเขียนข้อมูลจริงสำเร็จ เพื่อป้องกัน race condition
        if (key !== 'rm_last_sync_timestamp') {
          const now = Date.now();
          try {
            originalSetItem('rm_last_sync_timestamp', String(now));
          } catch (e) {}
          await fetch(`${baseUrl}/rmhome/rm_last_sync_timestamp.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(now)
          });
        }
        return true;
      } catch (err) {
        console.warn(`[CloudSync] Save failed for ${key}:`, err);
        return false;
      }
    },

    // ฟังการเปลี่ยนแปลงข้อมูลแบบ Real-time ข้ามทุกเครื่อง (Polling Timestamp)
    startRealtimeListener: function (callback) {
      const baseUrl = this.getUrl();
      if (!baseUrl) return;

      let lastTs = parseInt(localStorage.getItem('rm_last_sync_timestamp') || '0', 10);

      setInterval(async () => {
        try {
          const res = await fetch(`${baseUrl}/rmhome/rm_last_sync_timestamp.json?_t=${Date.now()}`);
          if (!res.ok) return;
          const cloudTs = await res.json();
          if (cloudTs && typeof cloudTs === 'number' && cloudTs > lastTs) {
            lastTs = cloudTs;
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
        const raw = localStorage.getItem(k);
        if (raw !== null && raw !== undefined && raw !== '') {
          try {
            payload[k] = JSON.parse(raw);
          } catch (e) {
            payload[k] = raw;
          }
        }
      });

      const now = Date.now();
      payload.rm_last_sync_timestamp = now;

      try {
        const res = await fetch(`${baseUrl}/rmhome.json`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.ok) {
          try {
            originalSetItem('rm_last_sync_timestamp', String(now));
          } catch (e) {}
        }
        return res.ok;
      } catch (err) {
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

  let _initialFetchDone = false;

  // Auto-sync Interceptor: เมื่อมีการเซฟ rm_ ใดๆ จะส่งสัญญาณข้ามแท็บและส่งขึ้น Cloud เฉพาะการแก้ไขจริง
  const originalSetItem = localStorage.setItem.bind(localStorage);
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
      if (!cloudDbStatusBadge) return;
      if (CloudSync.isConnected()) {
        cloudDbStatusBadge.innerHTML = '<span style="color:#16a34a; font-weight:700;">🟢 เชื่อมต่อ Cloud DB สำเร็จ (ออนไลน์ทั่วโลก)</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>🟢 Cloud DB ทำงานอยู่</span>';
      } else {
        cloudDbStatusBadge.innerHTML = '<span style="color:#ca8a04; font-weight:600;">🟡 ยังไม่ได้เชื่อมต่อ Cloud</span>';
        if (btnCloudSync) btnCloudSync.innerHTML = '<span>☁️ ตั้งค่า Cloud DB</span>';
      }
    }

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
