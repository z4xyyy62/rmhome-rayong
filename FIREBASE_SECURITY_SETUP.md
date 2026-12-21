# คู่มือตั้งค่าระบบความปลอดภัยหลังบ้าน (RMHome Rayong)

ทำตาม 6 ขั้นตอนนี้ใน Firebase Console ใช้เวลาประมาณ **5 นาที** เสร็จแล้วเว็บจะปลอดภัยระดับใช้งานจริงบน `.com` (คนนอกดูโค้ดหน้าเว็บได้ตามปกติ แต่ไม่สามารถแอบอ่านข้อมูลลูกค้า แก้ไขเว็บ หรือเจาะเข้าหลังบ้านได้)

---

## ขั้นตอนที่ 1: เปิดระบบล็อกอิน (Firebase Authentication)
1. เข้า [Firebase Console](https://console.firebase.google.com/) แล้วเลือกโปรเจกต์ `rmhome-35591`
2. เมนูซ้ายเลือก **Build → Authentication** → กด **Get started**
3. ไปที่แท็บ **Sign-in method** → คลิก **Email/Password**
4. เปิดสวิตช์ **Email/Password** (อันบน) → กด **Save**

---

## ขั้นตอนที่ 2: สร้างบัญชีแอดมินหลักคนแรก (Master Admin)
1. ในหน้า **Authentication** ไปที่แท็บ **Users**
2. กดปุ่ม **Add user**
3. ใส่อีเมลของคุณ (เช่น `owner@yourdomain.com`) และตั้งรหัสผ่านใหม่ที่คาดเดายาก (ห้ามใช้รหัสเก่า) → กด **Add user**

---

## ขั้นตอนที่ 3: เอา Web API Key มาใส่ในโค้ด
1. ใน Firebase Console กดรูปเฟือง **(Project settings)** มุมซ้ายบน
2. แท็บ **General** เลื่อนหาคำว่า **Web API Key** (ขึ้นต้นด้วย `AIza...`) แล้วคัดลอกมา
3. เปิดไฟล์ `js/firebase-config.js` ในโปรเจกต์ แล้ววางแทนคำว่า `PASTE_YOUR_FIREBASE_WEB_API_KEY_HERE`

> หมายเหตุ: `apiKey` ของ Firebase ไม่ใช่รหัสลับ เปิดเผยในหน้าเว็บได้ตามปกติของ Google ความปลอดภัยจริงบังคับอยู่ที่ **Database Rules** ในขั้นตอนที่ 4

---

## ขั้นตอนที่ 4: ล็อกฐานข้อมูล (Database Rules)
1. ใน Firebase Console เมนูซ้ายเลือก **Build → Realtime Database** → แท็บ **Rules**
2. เปิดไฟล์ `firebase.database.rules.json` ในโปรเจกต์แล้วคัดลอกทั้งหมดไปวางทับของเดิม
3. **สำคัญมาก:** แก้คำว่า `YOUR_MASTER_EMAIL@gmail.com` ในบรรทัดที่ 10 ให้เป็นอีเมล Master Admin ที่คุณสร้างในขั้นตอนที่ 2 (พิมพ์เป็นตัวพิมพ์เล็กทั้งหมด)
4. กดปุ่ม **Publish**

---

## ขั้นตอนที่ 5: ลบข้อมูลรหัสผ่านเก่าออกจากฐานข้อมูล
1. ในหน้า **Realtime Database → Data**
2. เปิดกิ่ง `rmhome` แล้วกดรูปถังขยะลบ `rm_admin_users` (และ `test` ถ้ามี) ทิ้งให้หมด

---

## ขั้นตอนที่ 6: ล็อกอินและเพิ่มแอดมินคนที่ 2 (หรือเพิ่มอีกในอนาคต)
1. Push โค้ดขึ้น GitHub (`git add -A`, `git commit -m "Enable Firebase Auth security"`, `git push`)
2. เปิดหน้า `admin.html` แล้วล็อกอินด้วยอีเมล Master Admin จากขั้นตอนที่ 2 (ระบบจะลงทะเบียนสิทธิ์ Master ให้อัตโนมัติในการล็อกอินครั้งแรก)
3. ไปที่เมนู **จัดการแอดมิน** → กรอกอีเมลและรหัสผ่านเริ่มต้นของแอดมินคนที่ 2 (เลือกสิทธิ์เป็น **ผู้ดูแลระบบหลัก (Master)** หรือ **แอดมินทั่วไป** ก็ได้) → กด **+ เพิ่มแอดมิน**
4. ในอนาคตถ้าจะมีแอดมินคนที่ 3, 4, 5 หรือต้องการถอดสิทธิ์ใครออก กดจัดการในหน้าแดชบอร์ดได้เลยทันที

---

## แนะนำเพิ่มเติมก่อนขึ้น `.com`
- **เปลี่ยน GitHub Repo เป็น Private:** เข้า GitHub → `rmhome-rayong` → **Settings → Danger Zone → Change visibility → Make private** (Vercel/Netlify ยัง Deploy จาก Private Repo ได้ฟรีตามปกติ)
