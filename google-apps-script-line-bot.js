/**
 * ============================================================================
 * RM HOME RAYONG - LINE Messaging API + Google Sheets (Turnkey Setup)
 * ============================================================================
 * วิธีใช้งาน:
 *   1. วาง LINE Channel Access Token ที่บรรทัด LINE_CHANNEL_ACCESS_TOKEN ด้านล่าง
 *   2. (แนะนำ) ถ้าอยากให้เด้งเฉพาะกลุ่มแอดมิน (ไม่ส่งหาลูกค้า):
 *      - เปิด Webhook URL ใน LINE Developers Console แล้ววาง Web App URL เดียวกันนี้
 *      - เชิญบอทเข้ากลุ่มแอดมิน แล้วพิมพ์คำว่า /id บอทจะตอบ Group ID กลับมาให้ทันที
 *      - เอา Group ID (ขึ้นต้นด้วย C...) มาใส่ใน TARGET_LINE_ID แล้ว Deploy ใหม่
 *   3. กด Deploy -> Manage deployments -> รูปดินสอ -> New version -> Deploy
 * ============================================================================
 */

// 1) วาง LINE Channel Access Token ของคุณตรงนี้ (จุดเดียวจบ!)
const LINE_CHANNEL_ACCESS_TOKEN = 'YOUR_LINE_CHANNEL_ACCESS_TOKEN_HERE';

// 2) ปลายทางที่ต้องการให้แจ้งเตือน:
//    - แนะนำ: ใส่ Group ID กลุ่มแอดมิน (ขึ้นต้นด้วย 'C...') หรือ User ID (ขึ้นต้นด้วย 'U...')
//    - ถ้ายังไม่ทราบ ID ให้ปล่อยเป็น 'BROADCAST' ไปก่อน หรือพิมพ์ /id ในกลุ่มที่เชิญบอทเข้า
const TARGET_LINE_ID = 'BROADCAST';

// ชื่อชีตใน Google Sheets และ URL หน้าแอดมิน (อัปเดตเป็น .com ได้เมื่อย้ายโดเมน)
const SHEET_NAME = 'Leads_ลูกค้าติดต่อ';
const ADMIN_DASHBOARD_URL = 'https://z4xyyy62.github.io/rmhome-rayong/admin.html';
const WEBSITE_URL = 'https://z4xyyy62.github.io/rmhome-rayong/';

// จำกัดจำนวนแจ้งเตือนป้องกันสแปม (สูงสุด 40 ครั้ง ต่อ 10 นาที)
const RATE_LIMIT_MAX = 40;
const RATE_LIMIT_WINDOW_SEC = 600;

// ----------------------------------------------------------------------------
// รับข้อมูล POST จากหน้าเว็บ หรือ Webhook จาก LINE (สำหรับคำสั่ง /id)
// ----------------------------------------------------------------------------
function doPost(e) {
  try {
    let data = {};
    if (e && e.postData && e.postData.contents) {
      try {
        data = JSON.parse(e.postData.contents);
      } catch (err) {
        data = e.parameter || {};
      }
    } else if (e && e.parameter) {
      data = e.parameter;
    }

    // กรณีเป็น Webhook Event จาก LINE (เช่น แอดมินพิมพ์ /id ในกลุ่มเพื่อดู Group ID)
    if (data && Array.isArray(data.events)) {
      handleLineWebhookEvents(data.events);
      return jsonResponse({ status: 'ok', source: 'line_webhook' });
    }

    // ตรวจ Rate Limit ป้องกันสแปม (ยกเว้นปุ่มทดสอบจากแอดมิน)
    const isTest = data.isTest === true || data.isTest === 'true';
    if (!isTest && isRateLimited()) {
      return jsonResponse({ status: 'rate_limited', message: 'Too many requests' });
    }

    const rawType = String(data.type || 'lead').toLowerCase();
    const type = (rawType === 'price_check' || rawType === 'review' || rawType === 'house_select') ? rawType : 'lead';

    const lead = {
      type: type,
      name: cleanText(data.name, 120, (type === 'price_check' || type === 'house_select') ? 'ลูกค้ายังไม่ได้กรอกชื่อ' : 'ไม่ระบุชื่อ'),
      phone: cleanText(data.phone, 40, type === 'lead' ? 'ไม่ระบุเบอร์โทร' : '-'),
      location: cleanText(data.location, 120, type === 'lead' ? 'ไม่ระบุทำเล' : '-'),
      budget: cleanText(data.budget, 120, 'ตามประเมินหน้างาน'),
      rating: Math.min(5, Math.max(1, parseInt(data.rating, 10) || 5)),
      message: cleanText(data.message, 1000, 'สนใจสร้างบ้านกับ RMHome'),
      time: cleanText(data.time, 80, Utilities.formatDate(new Date(), 'Asia/Bangkok', 'dd/MM/yyyy HH:mm:ss')),
      isTest: isTest
    };

    // 1. บันทึกลง Google Sheets (บันทึกทั้งลูกค้าติดต่อและเช็คราคา)
    if (type !== 'review') {
      appendLeadToSheet(lead);
    }

    // 2. ส่ง Flex Message เข้า LINE
    let lineResult = 'skipped_no_token';
    if (LINE_CHANNEL_ACCESS_TOKEN && LINE_CHANNEL_ACCESS_TOKEN !== 'YOUR_LINE_CHANNEL_ACCESS_TOKEN_HERE') {
      lineResult = sendLineNotification(lead);
    }

    return jsonResponse({
      status: 'success',
      message: 'บันทึกข้อมูลและส่งแจ้งเตือน LINE สำเร็จ',
      lineResult: lineResult,
      data: lead
    });

  } catch (error) {
    return jsonResponse({
      status: 'error',
      message: error.toString()
    });
  }
}

// ----------------------------------------------------------------------------
// ทดสอบสถานะผ่านเบราว์เซอร์ (GET Request)
// ----------------------------------------------------------------------------
function doGet() {
  const tokenConfigured = Boolean(
    LINE_CHANNEL_ACCESS_TOKEN && LINE_CHANNEL_ACCESS_TOKEN !== 'YOUR_LINE_CHANNEL_ACCESS_TOKEN_HERE'
  );
  return jsonResponse({
    status: 'online',
    service: 'RM HOME Rayong - LINE Notification Service',
    tokenConfigured: tokenConfigured,
    targetMode: (TARGET_LINE_ID && TARGET_LINE_ID !== 'BROADCAST') ? 'PUSH' : 'BROADCAST',
    time: Utilities.formatDate(new Date(), 'Asia/Bangkok', 'dd/MM/yyyy HH:mm:ss')
  });
}

// ----------------------------------------------------------------------------
// ฟังก์ชันช่วยหา Group ID / User ID อัตโนมัติ (พิมพ์ /id ในแชทหรือกลุ่ม LINE)
// ----------------------------------------------------------------------------
function handleLineWebhookEvents(events) {
  if (!LINE_CHANNEL_ACCESS_TOKEN || LINE_CHANNEL_ACCESS_TOKEN === 'YOUR_LINE_CHANNEL_ACCESS_TOKEN_HERE') {
    return;
  }
  events.forEach(function (ev) {
    if (!ev || ev.type !== 'message' || !ev.message || ev.message.type !== 'text') return;
    const text = String(ev.message.text || '').trim().toLowerCase();
    if (text !== '/id' && text !== '/groupid') return;

    const src = ev.source || {};
    const targetId = src.groupId || src.roomId || src.userId || '';
    const idLabel = src.groupId ? 'Group ID' : (src.roomId ? 'Room ID' : 'User ID');
    if (!targetId || !ev.replyToken) return;

    replyLineText(
      ev.replyToken,
      'RM HOME Bot\n' + idLabel + ' ของห้องนี้คือ:\n' + targetId +
      '\n\nนำรหัสนี้ไปใส่ในตัวแปร TARGET_LINE_ID ใน Google Apps Script ได้เลยครับ'
    );
  });
}

function replyLineText(replyToken, text) {
  try {
    UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + LINE_CHANNEL_ACCESS_TOKEN },
      payload: JSON.stringify({
        replyToken: replyToken,
        messages: [{ type: 'text', text: text }]
      }),
      muteHttpExceptions: true
    });
  } catch (e) {
    Logger.log('Reply error: ' + e.toString());
  }
}

// ----------------------------------------------------------------------------
// บันทึกข้อมูลลง Google Sheet
// ----------------------------------------------------------------------------
function appendLeadToSheet(lead) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return;
    let sheet = ss.getSheetByName(SHEET_NAME);

    if (!sheet) {
      sheet = ss.insertSheet(SHEET_NAME);
      sheet.appendRow([
        'วัน-เวลาที่ติดต่อ',
        'ชื่อลูกค้า',
        'เบอร์โทรศัพท์',
        'ทำเลที่ดิน / อำเภอ',
        'งบประมาณที่วางไว้',
        'รายละเอียดเพิ่มเติม',
        'สถานะการติดต่อ',
        'หมายเหตุ'
      ]);

      const headerRange = sheet.getRange(1, 1, 1, 8);
      headerRange.setBackground('#0e3d29');
      headerRange.setFontColor('#ffffff');
      headerRange.setFontWeight('bold');
      headerRange.setHorizontalAlignment('center');
      sheet.setFrozenRows(1);
    }

    const statusLabel = lead.isTest
      ? 'ทดสอบระบบ'
      : (lead.type === 'price_check'
        ? 'กดเช็คราคา (ยังไม่ทิ้งเบอร์)'
        : (lead.type === 'house_select' ? 'กดเลือกแบบบ้าน (ยังไม่ทิ้งเบอร์)' : 'ลูกค้าใหม่ (รอติดต่อกลับ)'));
    const noteLabel = lead.isTest
      ? 'ยิงทดสอบจาก Dashboard'
      : (lead.type === 'price_check'
        ? 'กดปุ่มเครื่องคำนวณราคา'
        : (lead.type === 'house_select' ? 'กดปุ่มปรึกษาสร้างแบบนี้' : 'ส่งจากฟอร์มหน้าเว็บไซต์'));

    sheet.appendRow([
      lead.time,
      lead.name,
      lead.phone,
      lead.location,
      lead.budget,
      lead.message,
      statusLabel,
      noteLabel
    ]);
  } catch (err) {
    Logger.log('Error writing to sheet: ' + err.toString());
  }
}

// ----------------------------------------------------------------------------
// ส่ง Flex Message เข้า LINE (รองรับ 3 แบบ: ลูกค้าติดต่อ / เช็คราคา / รีวิวใหม่)
// ----------------------------------------------------------------------------
function sendLineNotification(lead) {
  const cleanPhone = (lead.phone || '').replace(/[^0-9]/g, '');
  const telUrl = cleanPhone ? 'tel:' + cleanPhone : WEBSITE_URL;
  const isPriceCheck = lead.type === 'price_check';
  const isHouseSelect = lead.type === 'house_select';
  const isReview = lead.type === 'review';

  let headerBg = '#0c262c';
  let badgeTag = 'NEW LEAD';
  let badgeColor = '#22c55e';
  let badgeTitle = 'มีลูกค้าติดต่อสร้างบ้านใหม่';
  let altText = badgeTitle + ' คุณ ' + lead.name + ' (' + lead.phone + ')';

  if (lead.isTest) {
    headerBg = '#1e3a5f';
    badgeTag = 'TEST';
    badgeColor = '#38bdf8';
    badgeTitle = 'ทดสอบระบบแจ้งเตือน LINE';
    altText = badgeTitle + ' (' + lead.name + ')';
  } else if (isPriceCheck) {
    headerBg = '#1e293b';
    badgeTag = 'PRICE CHECK';
    badgeColor = '#f59e0b';
    badgeTitle = 'มีลูกค้ากดเช็คราคาบ้าน';
    altText = badgeTitle + ' งบประเมิน ' + lead.budget;
  } else if (isHouseSelect) {
    headerBg = '#2e1065';
    badgeTag = 'HOUSE SELECT';
    badgeColor = '#c084fc';
    badgeTitle = 'มีลูกค้ากดเลือกแบบบ้าน';
    altText = badgeTitle + ': ' + lead.budget;
  } else if (isReview) {
    headerBg = '#78350f';
    badgeTag = 'รีวิวลูกค้า';
    badgeColor = '#fde68a';
    badgeTitle = 'มีรีวิวใหม่จากลูกค้าหน้าเว็บ';
    altText = 'รีวิวใหม่ (' + lead.rating + '/5 ดาว) จากคุณ ' + lead.name;
  }

  const bodyContents = [];

  if (isReview) {
    const stars = '★'.repeat(lead.rating) + '☆'.repeat(5 - lead.rating);
    bodyContents.push(
      infoRow('ผู้รีวิว:', lead.name, '#0f172a', 'bold'),
      infoRow('คะแนน:', stars + ' (' + lead.rating + '/5)', '#b45309', 'bold')
    );
  } else if (isPriceCheck) {
    bodyContents.push(
      infoRow('ราคาประเมิน:', lead.budget, '#b45309', 'bold')
    );
  } else if (isHouseSelect) {
    bodyContents.push(
      infoRow('แบบบ้านที่เลือก:', lead.budget, '#0e3d29', 'bold')
    );
  } else {
    bodyContents.push(
      infoRow('ชื่อลูกค้า:', lead.name, '#0f172a', 'bold'),
      infoRow('เบอร์โทร:', lead.phone, '#0e3d29', 'bold'),
      infoRow('ทำเลที่ดิน:', lead.location, '#334155', 'regular'),
      infoRow('งบประมาณ:', lead.budget, '#b45309', 'bold')
    );
  }

  bodyContents.push(
    {
      type: 'box',
      layout: 'vertical',
      margin: 'sm',
      paddingAll: '10px',
      backgroundColor: '#f8fafc',
      cornerRadius: '8px',
      contents: [
        { type: 'text', text: isReview ? 'ข้อความรีวิว:' : 'รายละเอียด:', color: '#64748b', size: 'xs', weight: 'bold' },
        { type: 'text', text: lead.message, color: '#1e293b', size: 'sm', wrap: true, margin: 'xs' }
      ]
    },
    {
      type: 'text',
      text: lead.time,
      color: '#94a3b8',
      size: 'xxs',
      align: 'end',
      margin: 'sm'
    }
  );

  const footerButtons = [];
  if (!isPriceCheck && !isHouseSelect && !isReview && cleanPhone) {
    footerButtons.push({
      type: 'button',
      action: { type: 'uri', label: 'โทรหาลูกค้าทันที', uri: telUrl },
      style: 'primary',
      color: '#0e3d29',
      height: 'sm'
    });
  }
  footerButtons.push({
    type: 'button',
    action: { type: 'uri', label: 'เข้าแดชบอร์ด RM HOME', uri: ADMIN_DASHBOARD_URL },
    style: 'secondary',
    height: 'sm'
  });

  const flexPayload = {
    type: 'flex',
    altText: altText,
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: headerBg,
        paddingAll: '18px',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            alignItems: 'center',
            contents: [
              { type: 'text', text: 'RM HOME RAYONG', weight: 'bold', color: '#d4af37', size: 'xs', flex: 1 },
              { type: 'text', text: badgeTag, weight: 'bold', color: badgeColor, size: 'xxs', align: 'end' }
            ]
          },
          { type: 'text', text: badgeTitle, weight: 'bold', color: '#ffffff', size: 'md', margin: 'sm' }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#ffffff',
        paddingAll: '18px',
        spacing: 'md',
        contents: bodyContents
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#f1f5f9',
        paddingAll: '14px',
        spacing: 'sm',
        contents: footerButtons
      }
    }
  };

  let apiUrl = 'https://api.line.me/v2/bot/message/broadcast';
  let requestBody = { messages: [flexPayload] };

  if (TARGET_LINE_ID && TARGET_LINE_ID !== 'BROADCAST') {
    apiUrl = 'https://api.line.me/v2/bot/message/push';
    requestBody = { to: TARGET_LINE_ID, messages: [flexPayload] };
  }

  try {
    const response = UrlFetchApp.fetch(apiUrl, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + LINE_CHANNEL_ACCESS_TOKEN },
      payload: JSON.stringify(requestBody),
      muteHttpExceptions: true
    });
    const txt = response.getContentText();
    Logger.log('LINE Response: ' + txt);
    return txt || 'ok';
  } catch (e) {
    Logger.log('LINE Error: ' + e.toString());
    return 'error: ' + e.toString();
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------
function infoRow(label, value, color, weight) {
  return {
    type: 'box',
    layout: 'horizontal',
    contents: [
      { type: 'text', text: label, color: '#64748b', size: 'sm', flex: 3 },
      { type: 'text', text: String(value || '-'), weight: weight || 'regular', color: color || '#0f172a', size: 'sm', flex: 7, wrap: true }
    ]
  };
}

function cleanText(val, maxLen, fallback) {
  const s = String(val === undefined || val === null ? '' : val).trim();
  if (!s) return fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function isRateLimited() {
  try {
    if (typeof CacheService === 'undefined') return false;
    const cache = CacheService.getScriptCache();
    const key = 'rm_line_rl_count';
    const current = parseInt(cache.get(key) || '0', 10) || 0;
    if (current >= RATE_LIMIT_MAX) return true;
    cache.put(key, String(current + 1), RATE_LIMIT_WINDOW_SEC);
    return false;
  } catch (e) {
    return false;
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
