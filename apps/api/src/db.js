'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPass } = require('./auth');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'kusum.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);

db.exec(`
CREATE TABLE IF NOT EXISTS staff_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff'
);
CREATE TABLE IF NOT EXISTS guardians (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL, pass_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS patients (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, age INTEGER, gender TEXT,
  bed_code TEXT NOT NULL UNIQUE, diagnosis TEXT,
  guardian_name TEXT NOT NULL, guardian_phone TEXT NOT NULL, guardian_relation TEXT,
  linking_code TEXT NOT NULL UNIQUE, camera_id TEXT NOT NULL DEFAULT 'room_1',
  status TEXT NOT NULL DEFAULT 'active', section TEXT, room TEXT,
  admission_date TEXT, discharge_date TEXT
);
CREATE TABLE IF NOT EXISTS prescriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  medication TEXT NOT NULL, dose TEXT NOT NULL DEFAULT '', route TEXT NOT NULL DEFAULT '',
  frequency TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '',
  start_date TEXT, end_date TEXT, active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bboxes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, patient_id INTEGER NOT NULL REFERENCES patients(id),
  camera_id TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
  label TEXT, created_by INTEGER, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS bed_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, camera_id TEXT NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
  label TEXT NOT NULL, created_by INTEGER, active INTEGER NOT NULL DEFAULT 1,
  blur_enabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS access_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guardian_id INTEGER NOT NULL REFERENCES guardians(id),
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  submitted TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  reviewed_by INTEGER, created_at TEXT NOT NULL, decided_at TEXT
);
CREATE TABLE IF NOT EXISTS patient_access (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guardian_id INTEGER NOT NULL REFERENCES guardians(id),
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  bbox_id INTEGER NOT NULL REFERENCES bboxes(id),
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
  actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT
);
`);

const bedSlotCols = db.prepare('PRAGMA table_info(bed_slots)').all().map((c) => c.name);
if (!bedSlotCols.includes('blur_enabled')) db.exec('ALTER TABLE bed_slots ADD COLUMN blur_enabled INTEGER NOT NULL DEFAULT 0');

// Bed geometry belongs to a camera/bed slot, not to the patient occupying it.
const patientCols = db.prepare('PRAGMA table_info(patients)').all().map((c) => c.name);
if (!patientCols.includes('bed_slot_id')) db.exec('ALTER TABLE patients ADD COLUMN bed_slot_id INTEGER REFERENCES bed_slots(id)');
for (const [col, type] of [['section','TEXT'],['room','TEXT'],['admission_date','TEXT'],['discharge_date','TEXT']])
  if (!patientCols.includes(col)) db.exec(`ALTER TABLE patients ADD COLUMN ${col} ${type}`);
// Preserve any bed geometry from databases created by earlier app versions.
db.exec(`INSERT INTO bed_slots (camera_id,x,y,w,h,label,created_by)
  SELECT b.camera_id,b.x,b.y,b.w,b.h,COALESCE(b.label,'Bed'),b.created_by FROM bboxes b
  WHERE b.active=1 AND NOT EXISTS (SELECT 1 FROM bed_slots s WHERE s.camera_id=b.camera_id
    AND ABS(s.x-b.x)<0.0001 AND ABS(s.y-b.y)<0.0001 AND ABS(s.w-b.w)<0.0001 AND ABS(s.h-b.h)<0.0001)`);
db.exec(`UPDATE patients SET bed_slot_id=(SELECT s.id FROM bed_slots s JOIN bboxes b ON b.camera_id=s.camera_id
  AND ABS(s.x-b.x)<0.0001 AND ABS(s.y-b.y)<0.0001 AND ABS(s.w-b.w)<0.0001 AND ABS(s.h-b.h)<0.0001
  WHERE b.patient_id=patients.id AND b.active=1 ORDER BY b.id DESC LIMIT 1)
  WHERE bed_slot_id IS NULL AND EXISTS (SELECT 1 FROM bboxes b WHERE b.patient_id=patients.id AND b.active=1)`);

const now = () => new Date().toISOString();
const audit = (actor, action, detail = '') =>
  db.prepare('INSERT INTO audit_logs (ts, actor, action, detail) VALUES (?, ?, ?, ?)')
    .run(now(), actor, action, detail);

// Hospital credentials come from the environment, never a source-code default.
const adminEmail = String(process.env.HOSPITAL_ADMIN_EMAIL || '').trim().toLowerCase();
const adminPassword = process.env.HOSPITAL_ADMIN_PASSWORD || '';
if (!adminEmail || !adminPassword) {
  throw new Error('Set HOSPITAL_ADMIN_EMAIL and HOSPITAL_ADMIN_PASSWORD in apps/api/.env.local or the deployment environment.');
}
if (process.env.NODE_ENV === 'production' && adminPassword.length < 16) {
  throw new Error('HOSPITAL_ADMIN_PASSWORD must be at least 16 characters in production.');
}
const hadStaff = db.prepare('SELECT COUNT(*) c FROM staff_users').get().c > 0;
const existingAdmin = db.prepare("SELECT id FROM staff_users WHERE role='admin' ORDER BY id LIMIT 1").get();
if (existingAdmin) {
  db.prepare('UPDATE staff_users SET email=?, pass_hash=? WHERE id=?')
    .run(adminEmail, hashPass(adminPassword), existingAdmin.id);
} else {
  db.prepare('INSERT INTO staff_users (name, email, pass_hash, role) VALUES (?, ?, ?, ?)')
    .run('Hospital Administrator', adminEmail, hashPass(adminPassword), 'admin');
}
const seedSyntheticData = process.env.ALLOW_SYNTHETIC_DATA === 'true';
if (!hadStaff && seedSyntheticData) {
  db.prepare(`INSERT INTO patients
      (name, age, gender, bed_code, diagnosis, guardian_name, guardian_phone, guardian_relation, linking_code, camera_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('Alex Demo', 34, 'unspecified', 'DEMO-101', 'Demo observation',
      'Jordan Demo', '0000000000', 'family member', 'KSM-DEMO01', 'room_1');
  audit('system', 'seed', 'admin user + demo patient created');
  console.log(`[db] configured hospital admin ${adminEmail}; seeded local-only demo patient`);
}

// Repeatable synthetic trial roster: six additional staff and fifteen dated admissions.
if (seedSyntheticData) {
const trialStaff = ['Maya Patel','Noah Kim','Ava Singh','Liam Chen','Isha Rao','Ethan Shah'];
const addStaff = db.prepare("INSERT OR IGNORE INTO staff_users (name,email,pass_hash,role) VALUES (?,?,?,'staff')");
const trialStaffPassword = process.env.TRIAL_STAFF_PASSWORD || '';
if (trialStaffPassword) trialStaff.forEach((name, i) => {
  const email = `trial.staff${i+1}@hospital.test`;
  addStaff.run(name, email, hashPass(trialStaffPassword));
  db.prepare('UPDATE staff_users SET pass_hash=? WHERE email=?').run(hashPass(trialStaffPassword), email);
});
const trialPatients = [
 ['Aarav Mehta',41,'male','A-101','Cardiac observation','Mira Mehta','9000000001','cardiac','Ward A','Room A1',-2,5],
 ['Diya Nair',29,'female','A-102','Recovery','Kiran Nair','9000000002','surgical','Ward A','Room A1',-1,3],
 ['Kabir Das',56,'male','A-103','Respiratory care','Rina Das','9000000003','medical','Ward A','Room A1',-4,1],
 ['Anaya Iyer',35,'female','A-201','Post-operative care','Dev Iyer','9000000004','surgical','Ward A','Room A2',0,4],
 ['Vivaan Roy',63,'male','A-202','Observation','Leena Roy','9000000005','medical','Ward A','Room A2',-3,2],
 ['Sara Khan',24,'female','B-101','Hydration therapy','Amin Khan','9000000006','medical','Ward B','Room B1',-1,6],
 ['Reyansh Bose',48,'male','B-102','Orthopedic recovery','Tara Bose','9000000007','orthopedic','Ward B','Room B1',-5,2],
 ['Myra Gupta',52,'female','B-103','Cardiac monitoring','Raj Gupta','9000000008','cardiac','Ward B','Room B1',-2,7],
 ['Arjun Reddy',31,'male','B-201','Minor surgery recovery','Nila Reddy','9000000009','surgical','Ward B','Room B2',1,5],
 ['Zoya Ali',67,'female','C-101','Respiratory care','Omar Ali','9000000010','medical','Ward C','Room C1',-6,1],
 ['Ishaan Verma',39,'male','C-102','Observation','Pia Verma','9000000011','medical','Ward C','Room C1',-2,9],
 ['Tara Menon',45,'female','C-103','Post-operative care','Neil Menon','9000000012','surgical','Ward C','Room C1',0,3],
 ['Advik Jain',58,'male','C-201','Orthopedic recovery','Ritu Jain','9000000013','orthopedic','Ward C','Room C2',-3,4],
 ['Kiara Paul',27,'female','D-101','Observation','Ayan Paul','9000000014','medical','Ward D','Room D1',2,8],
 ['Rohan Sethi',71,'male','D-102','Cardiac observation','Nora Sethi','9000000015','cardiac','Ward D','Room D1',-4,3],
];
const addPatient = db.prepare(`INSERT INTO patients
 (name,age,gender,bed_code,diagnosis,guardian_name,guardian_phone,guardian_relation,linking_code,camera_id,section,room,admission_date,discharge_date)
 VALUES (?,?,?,?,?,?,?,?,?,'room_1',?,?,?,?) ON CONFLICT(bed_code) DO UPDATE SET
 name=excluded.name,age=excluded.age,gender=excluded.gender,diagnosis=excluded.diagnosis,
 guardian_name=excluded.guardian_name,guardian_phone=excluded.guardian_phone,guardian_relation=excluded.guardian_relation,
 linking_code=excluded.linking_code,camera_id=excluded.camera_id,section=excluded.section,room=excluded.room,
 admission_date=excluded.admission_date,discharge_date=excluded.discharge_date`);
const day = 86400000;
if (!db.prepare("SELECT id FROM audit_logs WHERE action='trial_dataset_seeded' LIMIT 1").get()) {
 trialPatients.forEach((p,i) => {
  const admission = new Date(Date.now() + p[10]*day).toISOString().slice(0,10);
  const discharge = new Date(Date.now() + p[11]*day).toISOString().slice(0,10);
  addPatient.run(...p.slice(0,8), `TRIAL-${String(i+1).padStart(3,'0')}`, p[8], p[9], admission, discharge);
 });
 audit('system','trial_dataset_seeded','6 synthetic staff accounts and 15 synthetic dated patients');
}
}

module.exports = { db, audit, now };
