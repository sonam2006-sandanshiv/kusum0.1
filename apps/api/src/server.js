'use strict';
const { loadLocalEnv, validateProductionEnv } = require('./config');
loadLocalEnv();
validateProductionEnv();
const Fastify = require('fastify');
const cors = require('@fastify/cors');
const { db, audit } = require('./db');
const { MEDIA_SECRET, hashPass, verifyPass, signSession, signMedia, verify } = require('./auth');
const { createPatientStreamSupervisor } = require('./patient-streams');
const patientStreams = createPatientStreamSupervisor(db);

const app = Fastify({ logger: { level: 'warn' } });
const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean);
const corsOrigin = (origin, callback) => callback(null, !origin || allowedOrigins.includes(origin));
app.register(cors, { origin: process.env.NODE_ENV === 'production' ? corsOrigin : true });

// ---------- helpers ----------
const normName = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const normPhone = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const nowISO = () => new Date().toISOString();
const todayLocal = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(new Date());

function session(req) {
  const h = req.headers.authorization || '';
  const data = verify(h.startsWith('Bearer ') ? h.slice(7) : null);
  return data && !data.m ? data : null; // sessions only; media tokens handled by /media/auth
}
function guard(req, reply, role) {
  const s = session(req);
  if (!s || (role && s.t !== role)) {
    reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  return s;
}
function getUser(t, id) {
  return t === 'staff'
    ? db.prepare('SELECT id, name, email, role FROM staff_users WHERE id = ?').get(id)
    : db.prepare('SELECT id, name, email, phone FROM guardians WHERE id = ?').get(id);
}

// ---------- auth ----------
app.post('/auth/login', async (req, reply) => {
  const { email, pass } = req.body || {};
  const e = String(email || '').trim().toLowerCase();
  const staff = db.prepare('SELECT * FROM staff_users WHERE lower(email) = ?').get(e);
  if (staff && verifyPass(pass || '', staff.pass_hash)) {
    audit(`staff:${staff.id}`, 'login');
    return { token: signSession('staff', staff.id), role: staff.role, name: staff.name };
  }
  const g = db.prepare('SELECT * FROM guardians WHERE lower(email) = ?').get(e);
  if (g && verifyPass(pass || '', g.pass_hash)) {
    audit(`guardian:${g.id}`, 'login');
    return { token: signSession('guardian', g.id), role: 'guardian', name: g.name };
  }
  reply.code(401).send({ error: 'invalid email or password' });
});

app.post('/auth/register', async (req, reply) => {
  const { name, email, phone, pass } = req.body || {};
  if (!name || !email || !pass) return reply.code(400).send({ error: 'name, email, pass required' });
  const e = String(email).trim().toLowerCase();
  if (db.prepare('SELECT id FROM guardians WHERE lower(email)=?').get(e))
    return reply.code(409).send({ error: 'email already registered' });
  const r = db.prepare('INSERT INTO guardians (name, email, phone, pass_hash) VALUES (?, ?, ?, ?)')
    .run(String(name).trim(), e, normPhone(phone), hashPass(pass));
  audit(`guardian:${r.lastInsertRowid}`, 'registered', e);
  return { token: signSession('guardian', r.lastInsertRowid), role: 'guardian', name };
});

app.get('/me', async (req, reply) => {
  const s = guard(req, reply);
  if (!s) return;
  const u = getUser(s.t, s.id);
  if (!u) return reply.code(401).send({ error: 'unauthorized' });
  return { role: s.t, ...u };
});

// ---------- patients (staff) ----------
app.get('/patients', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  return {
    patients: db.prepare(`
      SELECT p.*, b.id bbox_id, b.x bbox_x, b.y bbox_y, b.w bbox_w, b.h bbox_h
      FROM patients p LEFT JOIN bboxes b ON b.patient_id = p.id AND b.active = 1
      ORDER BY p.id`).all(),
  };
});

app.get('/occupancy', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : todayLocal();
  const patients = db.prepare(`SELECT id,name,age,gender,bed_code,diagnosis,guardian_name,guardian_phone,section,room,admission_date,discharge_date
    FROM patients WHERE section IS NOT NULL AND admission_date IS NOT NULL AND discharge_date IS NOT NULL
    AND status='active' ORDER BY section,room,bed_code`).all();
  const beds = [];
  for (const section of ['Ward A','Ward B','Ward C','Ward D']) for (let roomNo=1;roomNo<=2;roomNo++) for(let bedNo=1;bedNo<=3;bedNo++) {
    const room=`Room ${section.slice(-1)}${roomNo}`, code=`${section.slice(-1)}-${roomNo}0${bedNo}`;
    const patient=patients.find(p=>p.bed_code===code && p.admission_date<=date && p.discharge_date>=date);
    beds.push({section,room,bed_code:code,occupied:!!patient,patient:patient||null});
  }
  return {date,beds,staff_count:db.prepare('SELECT COUNT(*) n FROM staff_users').get().n,patient_count:patients.length};
});

app.post('/assistant', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  const question=String(req.body?.question||'').trim().slice(0,500);
  if(!question)return reply.code(400).send({error:'Ask a question first.'});
  const date=(question.match(/\b\d{4}-\d{2}-\d{2}\b/)||[])[0]||(/^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.date||''))?String(req.body.date):todayLocal());
  const records=db.prepare(`SELECT name,age,bed_code,diagnosis,section,room,admission_date,discharge_date FROM patients
    WHERE section IS NOT NULL AND admission_date IS NOT NULL AND discharge_date IS NOT NULL AND status='active'`).all();
  const active=records.filter(p=>p.admission_date<=date&&p.discharge_date>=date);
  const allBeds=[];for(const section of ['Ward A','Ward B','Ward C','Ward D'])for(let r=1;r<=2;r++)for(let b=1;b<=3;b++)allBeds.push(`${section.slice(-1)}-${r}0${b}`);
  const q=question.toLowerCase();
  const code=(question.match(/\b[A-D]-[12]0[1-3]\b/i)||[])[0]?.toUpperCase();
  const room=(question.match(/room\s+[a-d]\d/i)||[])[0]?.replace(/\s+/g,' ').toLowerCase();
  let facts;
  if(code && /vacan|availab|free|when/.test(q)) {
    const stays=records.filter(p=>p.bed_code===code).sort((a,b)=>a.admission_date.localeCompare(b.admission_date));
    const stay=stays.find(p=>p.admission_date<=date&&p.discharge_date>=date);
    const next=stays.find(p=>p.admission_date>date);
    const plusDay=d=>new Date(Date.parse(`${d}T00:00:00Z`)+86400000).toISOString().slice(0,10);
    facts=stay?`${code} is occupied by ${stay.name} through planned discharge ${stay.discharge_date}; vacant from ${plusDay(stay.discharge_date)}.`
      :next?`${code} is vacant on ${date}${next.admission_date>date?` until scheduled admission ${next.admission_date}`:''}; after ${next.name}'s planned discharge ${next.discharge_date}, vacant again from ${plusDay(next.discharge_date)}.`
      :`${code} is vacant on ${date}; no later admission is listed for this bed.`;
  } else if(/insight|summary|occup|overview|trend/.test(q)) {
    const upcoming=records.filter(p=>p.discharge_date>date&&p.discharge_date<=new Date(Date.parse(`${date}T00:00:00Z`)+7*86400000).toISOString().slice(0,10));
    const arrivals=records.filter(p=>p.admission_date>date&&p.admission_date<=new Date(Date.parse(`${date}T00:00:00Z`)+7*86400000).toISOString().slice(0,10));
    const byWard=['Ward A','Ward B','Ward C','Ward D'].map(w=>`${w}: ${active.filter(p=>p.section===w).length}/6 occupied`).join('; ');
    facts=`As of ${date}, ${active.length}/${allBeds.length} trial beds occupied (${Math.round(active.length/allBeds.length*100)}%); ${allBeds.length-active.length} vacant. ${byWard}. Next 7 days: ${upcoming.length} planned discharges, ${arrivals.length} planned admissions.`;
  } else if(/available|vacan|free/.test(q)) {
    const free=allBeds.filter(c=>!active.some(p=>p.bed_code===c));
    facts=free.length?`On ${date}, ${free.length} trial beds vacant: ${free.join(', ')}.`:`No trial beds vacant on ${date}.`;
  } else if(room) {
    const roomKey=room.replace('room ','').toUpperCase();const found=active.filter(p=>p.room.toUpperCase()===`ROOM ${roomKey}`);
    facts=found.length?found.map(p=>`${p.name}, ${p.bed_code}; age ${p.age}; listed diagnosis ${p.diagnosis}; planned discharge ${p.discharge_date}.`).join(' '):`${room.toUpperCase()} has no trial patients on ${date}.`;
  } else {
    const p=records.find(x=>q.includes(x.name.toLowerCase()));
    facts=p?`${p.name}, ${p.room}, ${p.section}, ${p.bed_code}; age ${p.age}; diagnosis ${p.diagnosis}; admitted ${p.admission_date}; planned discharge ${p.discharge_date}.`:'No matching trial record. Ask about a patient, room, availability date, or occupancy insights.';
  }
  const key=process.env.GROQ_API_KEY;
  if(!key)return {answer:facts,source:'local trial dataset',date};
  try {
    const response=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-oss-20b',max_tokens:120,messages:[
      {role:'system',content:'Rephrase FACTS clearly and concisely using plain text only. FACTS are authoritative. Never change dates, bed status, names, or counts. Trial records are synthetic. No medical advice.'},
      {role:'user',content:`Question: ${question}\nFACTS: ${facts}`}
    ]})});
    const payload=await response.json();
    return {answer:response.ok?(payload.choices?.[0]?.message?.content||facts).replace(/\*\*/g,''):facts,source:response.ok?'synthetic dataset + Groq':'local dataset (Groq unavailable)',date};
  } catch { return {answer:facts,source:'local dataset (Groq unavailable)',date}; }
});

app.post('/patients', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const { name, age, gender, bed_code, diagnosis, guardian_name, guardian_phone, guardian_relation, camera_id } = req.body || {};
  if (!name || !bed_code || !guardian_name || !guardian_phone)
    return reply.code(400).send({ error: 'name, bed_code, guardian_name, guardian_phone required' });
  const code = 'KSM-' + Array.from({ length: 6 }, () =>
    'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join('');
  try {
    const r = db.prepare(`INSERT INTO patients
      (name, age, gender, bed_code, diagnosis, guardian_name, guardian_phone, guardian_relation, linking_code, camera_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(String(name).trim(), age || null, gender || null, String(bed_code).trim().toUpperCase(),
        diagnosis || null, String(guardian_name).trim(), normPhone(guardian_phone),
        guardian_relation || null, code, camera_id || 'room_1');
    audit(`staff:${s.id}`, 'patient_created', `#${r.lastInsertRowid} ${name} bed ${bed_code}`);
    return { id: r.lastInsertRowid, linking_code: code };
  } catch (err) {
    return reply.code(409).send({ error: 'bed_code already exists' });
  }
});

app.patch('/patients/:id', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(req.params.id);
  if (!p) return reply.code(404).send({ error: 'not found' });
  const f = req.body || {};
  db.prepare(`UPDATE patients SET name=?, age=?, gender=?, diagnosis=?, guardian_name=?,
      guardian_phone=?, guardian_relation=?, camera_id=?, status=? WHERE id=?`)
    .run(f.name ?? p.name, f.age ?? p.age, f.gender ?? p.gender, f.diagnosis ?? p.diagnosis,
      f.guardian_name ?? p.guardian_name, f.guardian_phone ? normPhone(f.guardian_phone) : p.guardian_phone,
      f.guardian_relation ?? p.guardian_relation, f.camera_id ?? p.camera_id,
      f.status ?? p.status, p.id);
  if (f.status === 'inactive') {
    db.prepare('UPDATE patients SET bed_slot_id=NULL WHERE id=?').run(p.id);
    db.prepare("UPDATE patient_access SET status='revoked',revoked_at=? WHERE patient_id=? AND status='active'").run(nowISO(), p.id);
    db.prepare('UPDATE bboxes SET active=0 WHERE patient_id=?').run(p.id);
  }
  audit(`staff:${s.id}`, 'patient_updated', `#${p.id}`);
  return { ok: true };
});

// Staff-managed prescriptions are included in the linked guardian's live patient record.
app.get('/patients/:id/prescriptions', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  const patient = db.prepare('SELECT id FROM patients WHERE id=?').get(req.params.id);
  if (!patient) return reply.code(404).send({ error: 'patient not found' });
  return { prescriptions: db.prepare('SELECT * FROM prescriptions WHERE patient_id=? ORDER BY active DESC, updated_at DESC, id DESC').all(patient.id) };
});

app.post('/patients/:id/prescriptions', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const patient = db.prepare('SELECT id FROM patients WHERE id=?').get(req.params.id);
  if (!patient) return reply.code(404).send({ error: 'patient not found' });
  const f = req.body || {};
  const medication = String(f.medication || '').trim();
  const frequency = String(f.frequency || '').trim();
  if (!medication || !frequency) return reply.code(400).send({ error: 'medication and frequency are required' });
  const ts = nowISO();
  const r = db.prepare(`INSERT INTO prescriptions
    (patient_id,medication,dose,route,frequency,instructions,start_date,end_date,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(patient.id, medication, String(f.dose || '').trim(), String(f.route || '').trim(),
      frequency, String(f.instructions || '').trim(), f.start_date || null, f.end_date || null, ts, ts);
  audit(`staff:${s.id}`, 'prescription_added', `patient #${patient.id}, prescription #${r.lastInsertRowid}`);
  return { ok: true, id: r.lastInsertRowid };
});

app.patch('/patients/:patientId/prescriptions/:id', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const current = db.prepare('SELECT * FROM prescriptions WHERE id=? AND patient_id=?').get(req.params.id, req.params.patientId);
  if (!current) return reply.code(404).send({ error: 'prescription not found' });
  const f = req.body || {};
  const medication = String(f.medication ?? current.medication).trim();
  const frequency = String(f.frequency ?? current.frequency).trim();
  if (!medication || !frequency) return reply.code(400).send({ error: 'medication and frequency are required' });
  db.prepare(`UPDATE prescriptions SET medication=?,dose=?,route=?,frequency=?,instructions=?,start_date=?,end_date=?,active=?,updated_at=? WHERE id=?`)
    .run(medication, String(f.dose ?? current.dose).trim(), String(f.route ?? current.route).trim(), frequency,
      String(f.instructions ?? current.instructions).trim(), f.start_date === undefined ? current.start_date : (f.start_date || null),
      f.end_date === undefined ? current.end_date : (f.end_date || null), f.active === undefined ? current.active : (f.active ? 1 : 0), nowISO(), current.id);
  audit(`staff:${s.id}`, 'prescription_updated', `patient #${current.patient_id}, prescription #${current.id}`);
  return { ok: true };
});

app.delete('/patients/:patientId/prescriptions/:id', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const current = db.prepare('SELECT * FROM prescriptions WHERE id=? AND patient_id=?').get(req.params.id, req.params.patientId);
  if (!current) return reply.code(404).send({ error: 'prescription not found' });
  db.prepare('UPDATE prescriptions SET active=0,updated_at=? WHERE id=?').run(nowISO(), current.id);
  audit(`staff:${s.id}`, 'prescription_removed', `patient #${current.patient_id}, prescription #${current.id}`);
  return { ok: true };
});

// ---------- staff assigns/updates the bounding box a guardian will see ----------
app.post('/patients/:id/bbox', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(req.params.id);
  if (!p) return reply.code(404).send({ error: 'not found' });
  const { x, y, w, h } = req.body?.bbox || {};
  if (![x, y, w, h].every((v) => typeof v === 'number' && v >= 0 && v <= 1))
    return reply.code(400).send({ error: 'bbox {x,y,w,h} normalized 0..1 required' });
  db.prepare('UPDATE bboxes SET active = 0 WHERE patient_id = ?').run(p.id);
  const r = db.prepare(`INSERT INTO bboxes (patient_id, camera_id, x, y, w, h, label, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(p.id, p.camera_id, x, y, w, h, `${p.bed_code} bed`, s.id);
  // re-point any ACTIVE guardian access to the new box; the worker re-crops within ~5s
  db.prepare('UPDATE patient_access SET bbox_id = ? WHERE patient_id = ? AND status = ?')
    .run(r.lastInsertRowid, p.id, 'active');
  audit(`staff:${s.id}`, 'bbox_assigned', `patient #${p.id} (${p.bed_code}) -> guardian ${p.guardian_name} bbox ${JSON.stringify({ x, y, w, h })}`);
  return { ok: true, bbox_id: r.lastInsertRowid };
});

// Persist camera bed positions independently from patient records. Staff can
// draw them once, keep/reset them, then assign a patient from the roster.
app.get('/bed-slots', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  const camera = String(req.query.camera || 'room_1');
  return {
    slots: db.prepare(`SELECT s.*, p.id patient_id, p.name patient_name, p.bed_code
      FROM bed_slots s LEFT JOIN patients p ON p.bed_slot_id=s.id AND p.status='active'
      WHERE s.camera_id=? AND s.active=1 ORDER BY s.id`).all(camera),
    patients: db.prepare(`SELECT id, name, bed_code, camera_id FROM patients WHERE status='active' ORDER BY name`).all(),
  };
});

app.post('/bed-slots', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const { id, camera_id = 'room_1', label, x, y, w, h } = req.body || {};
  if (![x, y, w, h].every((v) => typeof v === 'number' && v >= 0 && v <= 1) || w < .02 || h < .02)
    return reply.code(400).send({ error: 'A valid normalized bed box is required.' });
  let slotId;
  if (id) {
    const r = db.prepare(`UPDATE bed_slots SET x=?, y=?, w=?, h=? WHERE id=? AND active=1`)
      .run(x, y, w, h, id);
    if (!r.changes) return reply.code(404).send({ error: 'bed slot not found' });
    slotId = Number(id);
    const occupant = db.prepare('SELECT id, bed_code FROM patients WHERE bed_slot_id=? AND status=\'active\'').get(slotId);
    if (occupant) {
      db.prepare('UPDATE bboxes SET active=0 WHERE patient_id=?').run(occupant.id);
      const b = db.prepare(`INSERT INTO bboxes (patient_id,camera_id,x,y,w,h,label,created_by) VALUES (?,?,?,?,?,?,?,?)`)
        .run(occupant.id, camera_id, x, y, w, h, `${occupant.bed_code} bed`, s.id);
      db.prepare("UPDATE patient_access SET bbox_id=? WHERE patient_id=? AND status='active'").run(b.lastInsertRowid, occupant.id);
    }
  } else {
    const r = db.prepare(`INSERT INTO bed_slots (camera_id,x,y,w,h,label,created_by) VALUES (?,?,?,?,?,?,?)`)
      .run(camera_id, x, y, w, h, label || 'Bed', s.id);
    slotId = Number(r.lastInsertRowid);
  }
  audit(`staff:${s.id}`, id ? 'bed_slot_updated' : 'bed_slot_created', `camera ${camera_id} slot ${slotId}`);
  return { ok: true, id: slotId };
});

app.post('/bed-slots/:id/assign', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const slot = db.prepare('SELECT * FROM bed_slots WHERE id=? AND active=1').get(req.params.id);
  if (!slot) return reply.code(404).send({ error: 'bed slot not found' });
  const patientId = req.body?.patient_id ? Number(req.body.patient_id) : null;
  const patient = patientId && db.prepare("SELECT * FROM patients WHERE id=? AND status='active'").get(patientId);
  if (patientId && !patient) return reply.code(404).send({ error: 'active patient not found' });
  if (patient && patient.camera_id !== slot.camera_id) return reply.code(400).send({ error: 'patient and bed slot must use the same camera' });
  const previous = db.prepare('SELECT id FROM patients WHERE bed_slot_id=? AND id<>?').get(slot.id, patientId || -1);
  if (previous) {
    db.prepare('UPDATE patients SET bed_slot_id=NULL WHERE id=?').run(previous.id);
    db.prepare("UPDATE patient_access SET status='revoked',revoked_at=? WHERE patient_id=? AND status='active'").run(nowISO(), previous.id);
    db.prepare('UPDATE bboxes SET active=0 WHERE patient_id=?').run(previous.id);
  }
  if (patient) {
    db.prepare('UPDATE patients SET bed_slot_id=NULL WHERE bed_slot_id=? AND id<>?').run(slot.id, patient.id);
    db.prepare('UPDATE patients SET bed_slot_id=? WHERE id=?').run(slot.id, patient.id);
    db.prepare('UPDATE bboxes SET active=0 WHERE patient_id=?').run(patient.id);
    const bbox = db.prepare(`INSERT INTO bboxes (patient_id,camera_id,x,y,w,h,label,created_by) VALUES (?,?,?,?,?,?,?,?)`)
      .run(patient.id, slot.camera_id, slot.x, slot.y, slot.w, slot.h, `${patient.name} · ${patient.bed_code}`, s.id);
    db.prepare("UPDATE patient_access SET bbox_id=? WHERE patient_id=? AND status='active'").run(bbox.lastInsertRowid, patient.id);
  }
  audit(`staff:${s.id}`, 'bed_slot_assigned', `slot ${slot.id} patient ${patientId || 'cleared'}`);
  return { ok: true };
});

app.post('/bed-slots/:id/reset', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const slot = db.prepare('SELECT * FROM bed_slots WHERE id=? AND active=1').get(req.params.id);
  if (!slot) return reply.code(404).send({ error: 'active bed box not found' });
  const occupants = db.prepare('SELECT id FROM patients WHERE bed_slot_id=?').all(slot.id);
  for (const p of occupants) {
    db.prepare('UPDATE patients SET bed_slot_id=NULL WHERE id=?').run(p.id);
    db.prepare("UPDATE patient_access SET status='revoked',revoked_at=? WHERE patient_id=? AND status='active'").run(nowISO(), p.id);
    db.prepare('UPDATE bboxes SET active=0 WHERE patient_id=?').run(p.id);
  }
  db.prepare('UPDATE bed_slots SET active=0 WHERE id=?').run(slot.id);
  audit(`staff:${s.id}`, 'bed_slot_reset', `camera ${slot.camera_id} slot ${slot.id}`);
  return { ok: true };
});

app.post('/bed-slots/:id/blur', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'enabled must be boolean' });
  const result = db.prepare('UPDATE bed_slots SET blur_enabled=? WHERE id=? AND active=1').run(enabled ? 1 : 0, req.params.id);
  if (!result.changes) return reply.code(404).send({ error: 'active bed box not found' });
  audit(`staff:${s.id}`, enabled ? 'bed_blur_enabled' : 'bed_blur_disabled', `slot ${req.params.id}`);
  return { ok: true, blur_enabled: enabled };
});

// ---------- guardian onboarding: submit access request ----------
app.post('/onboard', async (req, reply) => {
  const s = guard(req, reply, 'guardian');
  if (!s) return;
  const { linking_code, patient_name, guardian_name, guardian_phone } = req.body || {};
  const p = db.prepare('SELECT * FROM patients WHERE UPPER(linking_code) = UPPER(?)')
    .get(String(linking_code || '').trim());
  if (!p) return reply.code(404).send({ error: 'unknown linking code' });

  const failed = [];
  if (normName(patient_name) !== normName(p.name)) failed.push('patient_name');
  if (normName(guardian_name) !== normName(p.guardian_name)) failed.push('guardian_name');
  if (normPhone(guardian_phone) !== normPhone(p.guardian_phone)) failed.push('guardian_phone');
  if (failed.length)
    return reply.code(422).send({ error: 'details do not match hospital records', failed });

  const dup = db.prepare(`SELECT id FROM access_requests WHERE guardian_id=? AND patient_id=? AND status='pending'`)
    .get(s.id, p.id);
  if (dup) return reply.code(409).send({ error: 'request already pending' });

  const submitted = JSON.stringify({ patient_name, guardian_name, guardian_phone });
  const r = db.prepare(`INSERT INTO access_requests (guardian_id, patient_id, submitted, created_at)
    VALUES (?, ?, ?, ?)`).run(s.id, p.id, submitted, nowISO());
  audit(`guardian:${s.id}`, 'access_request_created', `patient #${p.id} request #${r.lastInsertRowid}`);
  return { ok: true, request_id: r.lastInsertRowid, patient: p.name };
});

app.get('/me/requests', async (req, reply) => {
  const s = guard(req, reply, 'guardian');
  if (!s) return;
  return { requests: db.prepare(`
    SELECT ar.id, ar.status, ar.created_at, ar.decided_at, p.name patient_name, p.bed_code
    FROM access_requests ar JOIN patients p ON p.id = ar.patient_id
    WHERE ar.guardian_id = ? ORDER BY ar.id DESC LIMIT 20`).all(s.id) };
});

// ---------- access requests (staff review) ----------
app.get('/requests', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  const status = req.query.status || 'pending';
  return { requests: db.prepare(`
    SELECT ar.*, g.name guardian_account_name, g.email guardian_email, g.phone guardian_phone,
           p.name patient_name, p.age, p.gender, p.bed_code, p.guardian_name rec_guardian_name,
           p.guardian_phone rec_guardian_phone, p.camera_id, p.bed_slot_id,
           s.x bed_x, s.y bed_y, s.w bed_w, s.h bed_h
    FROM access_requests ar
    JOIN guardians g ON g.id = ar.guardian_id
    JOIN patients p ON p.id = ar.patient_id
    LEFT JOIN bed_slots s ON s.id=p.bed_slot_id AND s.active=1
    WHERE ar.status = ? ORDER BY ar.id DESC`).all(status) };
});

app.post('/requests/:id/approve', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const ar = db.prepare('SELECT * FROM access_requests WHERE id = ? AND status = ?').get(req.params.id, 'pending');
  if (!ar) return reply.code(404).send({ error: 'pending request not found' });
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(ar.patient_id);
  if (!p || p.status !== 'active') return reply.code(409).send({ error: 'patient is inactive' });
  const savedSlot = p.bed_slot_id && db.prepare('SELECT * FROM bed_slots WHERE id=? AND active=1').get(p.bed_slot_id);
  const { x, y, w, h } = savedSlot || req.body?.bbox || {};
  if (![x, y, w, h].every((v) => typeof v === 'number' && v >= 0 && v <= 1))
    return reply.code(400).send({ error: 'bbox {x,y,w,h} normalized 0..1 required' });

  db.prepare('UPDATE bboxes SET active = 0 WHERE patient_id = ?').run(p.id);
  const bbox = db.prepare(`INSERT INTO bboxes (patient_id, camera_id, x, y, w, h, label, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(p.id, p.camera_id, x, y, w, h, `${p.bed_code} bed`, s.id);
  let slot = savedSlot || db.prepare(`SELECT * FROM bed_slots WHERE camera_id=? AND active=1
    AND ABS(x-?)<0.002 AND ABS(y-?)<0.002 AND ABS(w-?)<0.002 AND ABS(h-?)<0.002 LIMIT 1`).get(p.camera_id, x, y, w, h);
  if (!slot) {
    const created = db.prepare(`INSERT INTO bed_slots (camera_id,x,y,w,h,label,created_by) VALUES (?,?,?,?,?, ?,?)`)
      .run(p.camera_id, x, y, w, h, p.bed_code, s.id);
    slot = { id: created.lastInsertRowid };
  }
  db.prepare('UPDATE patients SET bed_slot_id=? WHERE id=?').run(slot.id, p.id);
  db.prepare('UPDATE access_requests SET status=?, reviewed_by=?, decided_at=? WHERE id=?')
    .run('approved', s.id, nowISO(), ar.id);
  db.prepare(`UPDATE patient_access SET status='revoked', revoked_at=? WHERE guardian_id=? AND status='active'`)
    .run(nowISO(), ar.guardian_id);
  db.prepare(`INSERT INTO patient_access (guardian_id, patient_id, bbox_id, created_at)
    VALUES (?, ?, ?, ?)`).run(ar.guardian_id, p.id, bbox.lastInsertRowid, nowISO());
  audit(`staff:${s.id}`, 'request_approved', `request #${ar.id} patient #${p.id} guardian #${ar.guardian_id} bbox ${JSON.stringify({ x, y, w, h })}`);
  return { ok: true };
});

app.post('/requests/:id/reject', async (req, reply) => {
  const s = guard(req, reply, 'staff');
  if (!s) return;
  const r = db.prepare(`UPDATE access_requests SET status='rejected', reviewed_by=?, decided_at=?
    WHERE id=? AND status='pending'`).run(s.id, nowISO(), req.params.id);
  if (!r.changes) return reply.code(404).send({ error: 'pending request not found' });
  audit(`staff:${s.id}`, 'request_rejected', `request #${req.params.id}`);
  return { ok: true };
});

// ---------- views ----------
app.get('/streams', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  const cams = db.prepare(`SELECT DISTINCT camera_id FROM bed_slots WHERE active=1
    UNION SELECT DISTINCT camera_id FROM patients WHERE status='active'`).all();
  const bed_slots = db.prepare(`SELECT s.id, s.camera_id, s.x, s.y, s.w, s.h, s.label, s.blur_enabled,
      p.id patient_id, p.name patient_name, p.bed_code
    FROM bed_slots s LEFT JOIN patients p ON p.bed_slot_id=s.id AND p.status='active'
    WHERE s.active=1`).all();
  return { cameras: cams.map((c) => c.camera_id), bed_slots };
});

app.get('/me/access', async (req, reply) => {
  const s = guard(req, reply, 'guardian');
  if (!s) return;
  const a = db.prepare(`
    SELECT p.id patient_id, p.name patient_name, p.bed_code, b.x, b.y, b.w, b.h,
           COALESCE(s.blur_enabled, 0) blur_enabled
    FROM patient_access pa JOIN patients p ON p.id = pa.patient_id
    JOIN bboxes b ON b.id = pa.bbox_id
    LEFT JOIN bed_slots s ON s.id=p.bed_slot_id AND s.active=1
    WHERE pa.guardian_id = ? AND pa.status = 'active'`).get(s.id);
  if (!a) return { access: null };
  const prescriptions = db.prepare(`SELECT id, medication, dose, route, frequency, instructions, start_date, end_date
    FROM prescriptions WHERE patient_id=? AND active=1 ORDER BY medication COLLATE NOCASE`).all(a.patient_id);
  return { access: { stream: `patient_${a.patient_id}`, blur_enabled: !!a.blur_enabled, bbox: { x: a.x, y: a.y, w: a.w, h: a.h },
    patient: { id: a.patient_id, name: a.patient_name, bed_code: a.bed_code }, prescriptions } };
});

// ---------- media tokens + MediaMTX auth hook ----------
const READABLE = /^(room_\w+_blurred|patient_\d+)$/;
const WORKER_URL = process.env.WORKER_URL || 'http://127.0.0.1:5600';

// YOLO bed suggestions from the vision worker's latest raw frame (staff clicks one
// to assign a patient's strict bounding box; every bed is returned, not just one).
app.get('/detect-beds', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  const camera = String(req.query.camera || 'room_1');
  try {
    const r = await fetch(`${WORKER_URL}/beds?camera=${encodeURIComponent(camera)}&secret=${encodeURIComponent(MEDIA_SECRET)}`);
    if (!r.ok) throw new Error(`worker HTTP ${r.status}`);
    return await r.json();
  } catch {
    return reply.code(502).send({ error: 'vision worker unavailable (is worker.py running?)' });
  }
});

app.get('/media/token', async (req, reply) => {
  const s = guard(req, reply);
  if (!s) return;
  const path = String(req.query.path || '');
  if (!READABLE.test(path)) return reply.code(400).send({ error: 'bad path' });
  if (s.t === 'guardian') {
    const a = db.prepare(`SELECT pa.patient_id FROM patient_access pa
      WHERE pa.guardian_id=? AND pa.status='active'`).get(s.id);
    if (!a || path !== `patient_${a.patient_id}`)
      return reply.code(403).send({ error: 'no active access for this stream' });
  }
  return { token: signMedia(path, s.id, s.t) };
});

// Called by MediaMTX for every publish/read. Allow = 2xx, deny = 401/403.
app.post('/media/auth', async (req, reply) => {
  const { action, path = '', query = '', user, pass, ip } = req.body || {};
  if (action === 'publish') {
    // Only the camera simulator + vision worker, carrying the shared secret.
    return user === 'publish' && pass === MEDIA_SECRET ? reply.code(200).send() : reply.code(403).send();
  }
  if (action === 'read') {
    const d = verify(new URLSearchParams(query).get('token'));
    if (!d || !d.m || d.p !== path || !READABLE.test(path)) return reply.code(403).send();
    if (d.r === 'guardian') {
      // Fresh DB check on every playback start -> revocation applies immediately.
      const a = db.prepare(`SELECT patient_id FROM patient_access WHERE guardian_id=? AND status='active'`).get(d.u);
      if (!a || path !== `patient_${a.patient_id}`) return reply.code(403).send();
    }
    return reply.code(200).send();
  }
  // api/metrics/pprof: local machine only
  const local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  return local ? reply.code(200).send() : reply.code(403).send();
});

// ---------- internal (vision worker) ----------
function internal(req, reply) {
  if (req.headers['x-internal-secret'] !== MEDIA_SECRET) {
    reply.code(403).send({ error: 'forbidden' });
    return false;
  }
  return true;
}
app.get('/internal/cameras', async (req, reply) => {
  if (!internal(req, reply)) return;
  return { cameras: db.prepare(`SELECT DISTINCT camera_id FROM patients WHERE status='active'`).all()
    .map((c) => c.camera_id) };
});
app.get('/internal/crops', async (req, reply) => {
  if (!internal(req, reply)) return;
  const rows = db.prepare(`
    SELECT p.id, p.camera_id, b.x, b.y, b.w, b.h
    FROM patient_access pa JOIN patients p ON p.id = pa.patient_id
    JOIN bboxes b ON b.id = pa.bbox_id
    WHERE pa.status = 'active'`).all();
  return { crops: rows.map((r) => ({
    stream: `patient_${r.id}`, camera_id: r.camera_id,
    bbox: { x: r.x, y: r.y, w: r.w, h: r.h } })) };
});

app.get('/internal/bed-blurs', async (req, reply) => {
  if (!internal(req, reply)) return;
  return { boxes: db.prepare('SELECT camera_id,x,y,w,h FROM bed_slots WHERE active=1 AND blur_enabled=1').all() };
});

// ---------- audit + health ----------
app.get('/audit', async (req, reply) => {
  if (!guard(req, reply, 'staff')) return;
  return { logs: db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200').all() };
});
app.get('/health', async () => ({ ok: true, ts: nowISO() }));

app.addHook('onClose', async () => patientStreams.stop());

app.listen({ port: process.env.PORT || 3001, host: process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1') })
  .then(() => {
    patientStreams.start();
    console.log('[api] listening on http://localhost:3001');
  })
  .catch((err) => { console.error(err); process.exit(1); });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => app.close().finally(() => process.exit(0)));
}
