// NoAgentApp backend — Node.js standard library only (node:http + node:sqlite).
// No npm dependencies. Requires Node >= 22.5 (node:sqlite); tested on Node 24.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'noagentapp.db');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'data', 'uploads');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const NIN_HASH_SECRET = process.env.NIN_HASH_SECRET || 'dev-only-change-me';
const MAX_BODY = Number(process.env.MAX_BODY_BYTES || 20 * 1024 * 1024); // media arrives base64

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS listings(
  id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER REFERENCES users(id),
  area TEXT NOT NULL, type TEXT NOT NULL, rent INTEGER NOT NULL, furnished TEXT NOT NULL DEFAULT 'Unfurnished',
  description TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', owner_name TEXT NOT NULL DEFAULT '',
  related TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
  verified INTEGER NOT NULL DEFAULT 0, sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS media(
  id INTEGER PRIMARY KEY AUTOINCREMENT, listing_id INTEGER REFERENCES listings(id),
  verification_id INTEGER, owner_id INTEGER, kind TEXT NOT NULL DEFAULT 'photo',
  filename TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL, file_path TEXT NOT NULL, private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS verifications(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id),
  listing_id INTEGER REFERENCES listings(id), full_name TEXT NOT NULL,
  nin_hash TEXT NOT NULL, nin_last4 TEXT NOT NULL,
  phone_confirmed INTEGER NOT NULL DEFAULT 0, consent INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, reviewed_at TEXT);
CREATE TABLE IF NOT EXISTS inspections(
  id INTEGER PRIMARY KEY AUTOINCREMENT, listing_id INTEGER NOT NULL REFERENCES listings(id),
  user_id INTEGER, name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inspection_messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, inspection_id INTEGER NOT NULL REFERENCES inspections(id),
  sender_id INTEGER, sender_role TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reports(
  id INTEGER PRIMARY KEY AUTOINCREMENT, listing_id INTEGER NOT NULL REFERENCES listings(id),
  user_id INTEGER, reason TEXT NOT NULL, details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
`);

// migration: main (hero) photo selection
{
  const cols = db.prepare('PRAGMA table_info(listings)').all().map(c => c.name);
  if (!cols.includes('main_media_id')) db.exec('ALTER TABLE listings ADD COLUMN main_media_id INTEGER');
  if (!cols.includes('removal_requested_at')) db.exec('ALTER TABLE listings ADD COLUMN removal_requested_at TEXT');
  if (!cols.includes('removal_reason')) db.exec("ALTER TABLE listings ADD COLUMN removal_reason TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('deleted_at')) db.exec('ALTER TABLE listings ADD COLUMN deleted_at TEXT');
  if (!cols.includes('development_stage')) db.exec("ALTER TABLE listings ADD COLUMN development_stage TEXT NOT NULL DEFAULT 'Completed'");
  if (!cols.includes('bedrooms')) db.exec('ALTER TABLE listings ADD COLUMN bedrooms INTEGER');
  if (!cols.includes('bathrooms')) db.exec('ALTER TABLE listings ADD COLUMN bathrooms INTEGER');
  if (!cols.includes('floor_level')) db.exec("ALTER TABLE listings ADD COLUMN floor_level TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('parking_spaces')) db.exec('ALTER TABLE listings ADD COLUMN parking_spaces INTEGER');
  if (!cols.includes('water_supply')) db.exec("ALTER TABLE listings ADD COLUMN water_supply TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('electricity')) db.exec("ALTER TABLE listings ADD COLUMN electricity TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('features')) db.exec("ALTER TABLE listings ADD COLUMN features TEXT NOT NULL DEFAULT '[]'");
  if (!cols.includes('agreement_fee')) db.exec('ALTER TABLE listings ADD COLUMN agreement_fee INTEGER NOT NULL DEFAULT 0');
  const mediaCols = db.prepare('PRAGMA table_info(media)').all().map(c => c.name);
  if (!mediaCols.includes('category')) db.exec("ALTER TABLE media ADD COLUMN category TEXT NOT NULL DEFAULT ''");
  const inspCols = db.prepare('PRAGMA table_info(inspections)').all().map(c => c.name);
  if (!inspCols.includes('counter_start')) db.exec('ALTER TABLE inspections ADD COLUMN counter_start TEXT');
  if (!inspCols.includes('counter_end')) db.exec('ALTER TABLE inspections ADD COLUMN counter_end TEXT');
  if (!inspCols.includes('confirmed_date')) db.exec('ALTER TABLE inspections ADD COLUMN confirmed_date TEXT');
  if (!inspCols.includes('tenant_hidden')) db.exec('ALTER TABLE inspections ADD COLUMN tenant_hidden INTEGER NOT NULL DEFAULT 0');
  if (!inspCols.includes('landlord_hidden')) db.exec('ALTER TABLE inspections ADD COLUMN landlord_hidden INTEGER NOT NULL DEFAULT 0');
}
// Standard photo categories for uniform listings.
const PHOTO_CATEGORIES = ['Exterior / Front Elevation','Living Room','Kitchen','Dining Area',
  'Bedrooms','Bathrooms / Toilets','Hallway / Corridor','Balcony / Terrace / Yard',
  'Parking Area / Garage','Compound / Entrance Gate','Storage / Utility Room','Special Features'];
// Verified-owner carry-over backfill: an owner with an approved verification
// is verified for all their listings, including ones created before this fix
// (e.g. an approved-but-unverified listing with no pending verification).
db.exec(`UPDATE listings SET verified=1 WHERE verified=0 AND sample=0 AND status!='deleted'
  AND owner_id IN (SELECT user_id FROM verifications WHERE status='approved')`);
const now = () => new Date().toISOString();
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, 'hex'));
}
const ninHash = nin => crypto.createHmac('sha256', NIN_HASH_SECRET).update(nin).digest('hex');

// ---- seed sample listings (only when table is empty) ----
if (db.prepare('SELECT COUNT(*) c FROM listings').get().c === 0) {
  const seed = [
    ['Ajegunle','Self-contained',350000,'Unfurnished','Room self-contained near Boundary, water running, prepaid meter.','Sample Owner A','+234 800 000 0001'],
    ['Amukoko','1 bedroom',500000,'Unfurnished','Room and parlour self-contained, tiled, fenced compound.','Sample Owner B','+234 800 000 0002'],
    ['Alaba Oro','2 bedroom',800000,'Unfurnished','2 bedroom flat, POP ceiling, close to Alaba Oro bus stop.','Sample Owner C','+234 800 000 0003'],
    ['Awodi-Ora','Single room',180000,'Unfurnished','Single room in a quiet compound, shared kitchen.','Sample Owner D','+234 800 000 0004'],
    ['Ajegunle','1 bedroom',650000,'Furnished','Furnished mini flat with AC and inverter.','Sample Owner E','+234 800 000 0005'],
    ['Amukoko','Self-contained',300000,'Unfurnished','Self-contained off Ojo Road, borehole water.','Sample Owner F','+234 800 000 0006'],
    ['Awodi-Ora','2 bedroom',900000,'Unfurnished','2 bedroom flat upstairs, balcony, prepaid meter.','Sample Owner G','+234 800 000 0007'],
    ['Alaba Oro','Self-contained',400000,'Furnished','Furnished self-contained, bed and wardrobe included.','Sample Owner H','+234 800 000 0008'],
  ];
  const ins = db.prepare(`INSERT INTO listings(owner_id,area,type,rent,furnished,description,owner_name,phone,status,verified,sample,created_at,updated_at)
    VALUES(NULL,?,?,?,?,?,?,?,'approved',1,1,?,?)`);
  for (const s of seed) ins.run(...s, now(), now());
}
// Property Type describes the building; Bedrooms is the room count.
// Convert legacy types like "2 bedroom" -> Flat / Apartment with bedrooms=2.
const PROPERTY_TYPES = ['Single Room','Self-Contained','Flat / Apartment','Duplex','Bungalow',
  'Terrace House','Semi-Detached House','Detached House',"Boys' Quarters"];
db.exec(`UPDATE listings SET bedrooms=1 WHERE type='1 bedroom' AND bedrooms IS NULL;
  UPDATE listings SET bedrooms=2 WHERE type='2 bedroom' AND bedrooms IS NULL;
  UPDATE listings SET type='Flat / Apartment' WHERE type IN ('1 bedroom','2 bedroom');
  UPDATE listings SET type='Self-Contained' WHERE type='Self-contained';
  UPDATE listings SET type='Single Room' WHERE type='Single room';
  UPDATE listings SET bedrooms=1 WHERE type IN ('Self-Contained','Single Room') AND bedrooms IS NULL;`);
function listingTitle(row) {
  const type = row.type || 'Property';
  if (row.bedrooms && !['Single Room','Self-Contained'].includes(type)) {
    const short = type === 'Flat / Apartment' ? 'Flat' : type;
    return `${row.bedrooms} Bedroom ${short}`;
  }
  return type;
}

// ---- helpers ----
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS' });
  res.end(body);
}
const err = (res, code, msg) => send(res, code, { error: msg });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}
function authUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const row = db.prepare('SELECT user_id FROM sessions WHERE token_hash=?').get(sha256(h.slice(7)));
  if (!row) return null;
  return db.prepare('SELECT id,name,phone,created_at FROM users WHERE id=?').get(row.user_id) || null;
}
const isAdmin = req => !!ADMIN_TOKEN &&
  (req.headers['x-admin-token'] === ADMIN_TOKEN || req.headers.authorization === `Bearer ${ADMIN_TOKEN}`);
function issueToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token_hash,user_id,created_at) VALUES(?,?,?)').run(sha256(token), userId, now());
  return token;
}
function verificationStatusFor(row) {
  if (row.verified) return 'approved';
  if (!row.owner_id) return 'not submitted';
  const rows = db.prepare('SELECT status FROM verifications WHERE user_id=? ORDER BY id DESC').all(row.owner_id);
  if (!rows.length) return 'not submitted';
  if (rows.some(r => r.status === 'pending')) return 'pending';
  return rows[0].status; // rejected (approved would have set verified)
}
function verificationSummaryFor(row) {
  if (!row.owner_id) return null;
  const v = db.prepare(`SELECT * FROM verifications WHERE user_id=?
    ORDER BY (status='pending') DESC, id DESC LIMIT 1`).get(row.owner_id);
  if (!v) return null;
  const docs = db.prepare('SELECT id,kind,filename,mime,size FROM media WHERE verification_id=? ORDER BY id').all(v.id)
    .map(m => ({ ...m, url: `/api/media/${m.id}` }));
  return { id: v.id, status: v.status, fullName: v.full_name, ninLast4: v.nin_last4,
    phoneConfirmed: !!v.phone_confirmed, consent: !!v.consent, documents: docs, createdAt: v.created_at };
}
function publicListing(row, req = null) {
  if (!row) return null;
  const viewer = req ? authUser(req) : null;
  // Removal requested: listing stays visible as Temporarily Unavailable,
  // but landlord contact is hidden from tenants until admin decides.
  const contactVisible = (row.status === 'approved' && !!row.verified && !row.removal_requested_at) ||
    (req && isAdmin(req)) || (viewer && viewer.id === row.owner_id);
  const showVerification = (req && isAdmin(req)) || (viewer && viewer.id === row.owner_id);
  const media = db.prepare('SELECT id,kind,filename,mime,size,category FROM media WHERE listing_id=? AND private=0 ORDER BY id').all(row.id)
    .map(m => ({ ...m, url: `/api/media/${m.id}`, isMain: m.id === row.main_media_id }));
  return { id: row.id, title: listingTitle(row), mainMediaId: row.main_media_id || null, ownerId: row.owner_id, area: row.area, type: row.type, rent: row.rent,
    furnished: row.furnished, developmentStage: row.development_stage || 'Completed',
    bedrooms: row.bedrooms, bathrooms: row.bathrooms, floorLevel: row.floor_level || '',
    parkingSpaces: row.parking_spaces, waterSupply: row.water_supply || '',
    electricity: row.electricity || '',
    features: (() => { try { return JSON.parse(row.features || '[]'); } catch { return []; } })(),
    description: row.description, phone: contactVisible ? row.phone : null, ownerName: row.owner_name,
    related: row.related, status: row.status, verified: !!row.verified, sample: !!row.sample,
    verificationStatus: showVerification ? verificationStatusFor(row) : null,
    verification: showVerification ? verificationSummaryFor(row) : null,
    removalRequested: !!row.removal_requested_at, temporarilyUnavailable: !!row.removal_requested_at, removalReason: row.removal_reason || '', deletedAt: row.deleted_at || null,
    agreementFee: row.agreement_fee || 0,
    fees: { agent: 0, inspection: 0, agreement: row.agreement_fee || 0 }, totalMoveIn: row.rent + (row.agreement_fee || 0),
    media, createdAt: row.created_at, updatedAt: row.updated_at };
}
function latestListingForOwner(userId) {
  return db.prepare(`SELECT * FROM listings WHERE owner_id=? AND sample=0 AND status!='deleted'
    ORDER BY (status IN ('pending','approved')) DESC, verified ASC, id DESC LIMIT 1`).get(userId) || null;
}
function ownerIsVerified(userId) {
  return !!db.prepare("SELECT 1 FROM verifications WHERE user_id=? AND status='approved' LIMIT 1").get(userId);
}
function publicVerification(row) { // NEVER includes full NIN or its hash
  if (!row) return null;
  const linked = row.listing_id ? getListing(row.listing_id) : null;
  const docs = db.prepare('SELECT id,kind,filename,mime,size FROM media WHERE verification_id=? ORDER BY id').all(row.id)
    .map(m => ({ ...m, url: `/api/media/${m.id}`, isMain: m.id === row.main_media_id }));
  return { id: row.id, mainMediaId: row.main_media_id || null, userId: row.user_id, listingId: row.listing_id, fullName: row.full_name,
    ninLast4: row.nin_last4, phoneConfirmed: !!row.phone_confirmed, consent: !!row.consent,
    status: row.status, documents: docs, createdAt: row.created_at, reviewedAt: row.reviewed_at,
    listing: linked ? { id: linked.id, type: linked.type, area: linked.area, status: linked.status, verified: !!linked.verified } : null };
}
function saveMedia({ listingId = null, verificationId = null, ownerId = null, kind = 'photo', filename, mime, dataBase64, isPrivate = 0, category = '' }) {
  if (!filename || !dataBase64) throw new Error('filename and dataBase64 required');
  const b64 = String(dataBase64).replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new Error('empty file');
  const safe = path.basename(String(filename)).replace(/[^\w.\- ]/g, '_') || 'file';
  const dir = path.join(UPLOAD_DIR, verificationId ? `verification-${verificationId}` : `listing-${listingId || 'misc'}`);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safe}`);
  fs.writeFileSync(filePath, buf);
  const safeCategory = PHOTO_CATEGORIES.includes(category) ? category : '';
  const info = db.prepare(`INSERT INTO media(listing_id,verification_id,owner_id,kind,filename,mime,size,file_path,private,created_at,category)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(listingId, verificationId, ownerId, kind, safe,
    mime || 'application/octet-stream', buf.length, filePath, isPrivate, now(), safeCategory);
  return { id: Number(info.lastInsertRowid), kind, filename: safe, mime: mime || 'application/octet-stream',
    size: buf.length, category: safeCategory, url: `/api/media/${info.lastInsertRowid}` };
}
const ADMIN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NoAgentApp Admin</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#f6f7f4;color:#17251b}
main{max-width:960px;margin:auto;padding:20px}h1{margin:0 0 6px}h2{margin-top:32px}
.card{background:#fff;border:1px solid #dfe5dc;border-radius:14px;padding:16px;margin:12px 0;box-shadow:0 1px 4px #0001}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.muted{color:#657268}.err{color:#a11}.ok{color:#176b35}
input{flex:1;min-width:220px;padding:12px;border:1px solid #b9c4b8;border-radius:10px;font-size:16px}
input[type=checkbox]{flex:none;min-width:0;width:20px;height:20px;padding:0;accent-color:#14532d}
.remember{display:flex;gap:8px;align-items:center;margin-top:12px;cursor:pointer}
button{padding:10px 16px;border:0;border-radius:10px;background:#14532d;color:#fff;font-weight:650;cursor:pointer}
button.reject,button.delete{background:#9b2226}button.secondary{background:#e8eee7;color:#17351f}button:disabled{opacity:.55}
.removal-notice{margin-top:14px;padding:10px 12px;border:2px solid #b45309;border-radius:10px;background:#fef3c7;color:#7c2d12;font-weight:700}
button.decline-removal{background:#b45309}
.meta{line-height:1.55;overflow-wrap:anywhere}.actions{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap}
a{color:#14532d;font-weight:650}.badge{display:inline-block;background:#e8eee7;border-radius:999px;padding:2px 9px;font-size:13px}
.badge.good{background:#dcfce7;color:#14532d;font-weight:700}.badge.warn{background:#fef3c7;color:#92400e;font-weight:700}
.badge.bad{background:#fee2e2;color:#991b1b;font-weight:700}.verify-note{margin-top:8px;font-weight:650}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:18px 0 10px}
.tabs button{width:auto;background:#e8eee7;color:#17351f;border-radius:999px}
.tabs button.active{background:#14532d;color:#fff}
#search{width:100%;margin-bottom:6px}
.panels{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px}
@media(max-width:560px){.panels{grid-template-columns:1fr}}
.panel{background:#f6f7f4;border:1px solid #e2e8e0;border-radius:12px;padding:12px;line-height:1.55}
.panel b{display:block;margin-bottom:4px}
details{margin-top:12px}summary{cursor:pointer;font-weight:700;color:#14532d}
.pager{display:flex;gap:10px;align-items:center;justify-content:center;margin:16px 0}
.pager button{width:auto}
</style></head><body><main>
<h1>NoAgentApp Admin</h1>
<p class="muted">Approve landlord listings and verifications. Your admin token stays in this browser tab session, unless you choose to remember it on this device.</p>
<section class="card"><label for="token"><strong>Admin token</strong></label>
<div class="row" style="margin-top:10px"><input id="token" type="password" autocomplete="off" placeholder="Paste admin token">
<button id="connect">Connect</button><button id="clear" class="secondary">Clear token</button>
<button id="refresh" class="secondary">Refresh</button></div>
<label class="remember" for="remember"><input id="remember" type="checkbox">Remember me on this device</label>
<p id="status" class="muted" role="status"></p></section>
<div class="tabs" id="tabs">
<button data-tab="needs" class="active">Needs action <span id="count-needs">0</span></button>
<button data-tab="waiting">Waiting on landlord <span id="count-waiting">0</span></button>
<button data-tab="all">All listings <span id="count-all">0</span></button>
<button data-tab="reports">Reports <span id="count-reports">0</span></button>
</div>
<input id="search" type="search" placeholder="Search name, phone, area, or listing #…">
<div id="queue"></div>
<div class="pager"><button id="prev-page" class="secondary">‹ Prev</button><span id="page-info" class="muted"></span><button id="next-page" class="secondary">Next ›</button></div>
</main><script>
'use strict';
var tokenInput=document.getElementById('token'),rememberInput=document.getElementById('remember'),statusEl=document.getElementById('status');
var rememberedToken=localStorage.getItem('noagent_admin_token')||'';
tokenInput.value=rememberedToken||sessionStorage.getItem('noagent_admin_token')||'';
rememberInput.checked=!!rememberedToken;
function token(){return tokenInput.value.trim();}
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function money(v){return '₦'+Number(v||0).toLocaleString('en-NG');}
function setStatus(msg,cls){statusEl.textContent=msg;statusEl.className=cls||'muted';}
async function api(path,opts){
  opts=opts||{};opts.headers=Object.assign({'Content-Type':'application/json','X-Admin-Token':token()},opts.headers||{});
  var r=await fetch(path,opts),data={};try{data=await r.json();}catch(e){}
  if(!r.ok)throw new Error(data.error||('Request failed ('+r.status+')'));
  return data;
}
async function viewMedia(id){
  try{
    var r=await fetch('/api/media/'+id,{headers:{'X-Admin-Token':token()}});
    if(!r.ok)throw new Error('Could not open file ('+r.status+')');
    var url=URL.createObjectURL(await r.blob());window.open(url,'_blank','noopener');
    setTimeout(function(){URL.revokeObjectURL(url);},60000);
  }catch(e){setStatus(e.message,'err');}
}
function mediaLinks(items){
  if(!items||!items.length)return '<span class="muted">None</span>';
  return items.map(function(m){return '<a href="#" data-media="'+m.id+'">'+esc(m.category||m.kind)+': '+esc(m.filename)+'</a>';}).join('<br>');
}
var allListings=[],allReports=[],activeTab='needs',page=1,query='';
var PAGE_SIZE=20;
function vsOf(l){return l.verificationStatus||(l.verified?'approved':'not submitted');}
function isNeeds(l){return !l.sample&&l.status!=='deleted'&&(vsOf(l)==='pending'||(l.status==='pending'&&l.verified)||l.removalRequested);}
function isWaiting(l){return !l.sample&&l.status!=='deleted'&&!l.verified&&(vsOf(l)==='not submitted'||vsOf(l)==='rejected');}
function tabItems(){
 var items;
 if(activeTab==='needs')items=allListings.filter(isNeeds).sort(function(a,b){return String(a.createdAt).localeCompare(String(b.createdAt));});
 else if(activeTab==='waiting')items=allListings.filter(isWaiting).sort(function(a,b){return String(a.createdAt).localeCompare(String(b.createdAt));});
 else if(activeTab==='all')items=allListings.slice();
 else items=allReports.filter(function(r){return r.status==='open';});
 if(query&&activeTab!=='reports'){
  var q=query.toLowerCase();
  items=items.filter(function(l){return ('#'+l.id+' '+l.ownerName+' '+l.phone+' '+l.area+' '+l.type).toLowerCase().indexOf(q)>-1;});
 }
 return items;}
function propertyPanel(l){
 var label=l.status==='approved'?'✓ Approved':l.status==='pending'?'⏳ Awaiting approval':esc(l.status);
 var cls=l.status==='approved'?'ok':l.status==='pending'?'':'err';
 var photos=(l.media||[]).filter(function(m){return m.kind==='photo';}).length;
 var videos=(l.media||[]).filter(function(m){return m.kind==='video';}).length;
 return '<div class="panel"><b>Property</b><span class="'+cls+'" style="font-weight:700">'+label+'</span><br>'+
 '<span class="muted">'+photos+' photo(s) · '+videos+' video(s) · '+esc(l.furnished)+' · '+esc(l.developmentStage||'Completed')+(l.bedrooms!=null?' · '+l.bedrooms+' bed':'')+(l.bathrooms!=null?' · '+l.bathrooms+' bath':'')+'</span></div>';}
function landlordPanel(l){
 var vs=vsOf(l),v=l.verification;
 var label=vs==='approved'?'✓ Already verified':vs==='pending'?'⏳ Verification waiting':
  vs==='rejected'?'✗ Verification rejected':'⚠️ Verification NOT submitted';
 var cls=vs==='approved'?'ok':vs==='pending'?'':'err';
 var extra=v?'<br><span class="muted">'+esc(v.fullName)+' · NIN ••••'+esc(v.ninLast4)+
  ' · phone '+(v.phoneConfirmed?'confirmed':'not confirmed')+' · '+(v.documents?v.documents.length:0)+' document(s)</span>':
  '<br><span class="muted">Owner must complete landlord verification in the app.</span>';
 return '<div class="panel"><b>Landlord</b><span class="'+cls+'" style="font-weight:700">'+label+'</span>'+extra+'</div>';}
function rejectMenu(l){
 var v=l.verification;
 var landlord=(v&&v.status==='pending')?'<button class="reject" data-action="reject" data-kind="verifications" data-id="'+v.id+'">Reject landlord only</button>':'';
 var both=(v&&v.status==='pending')?'<button class="reject" data-action="reject-both" data-id="'+l.id+'" data-vid="'+v.id+'">Reject both</button>':'';
 return '<details><summary>Reject…</summary><div class="actions">'+
 '<button class="reject" data-action="reject" data-kind="listings" data-id="'+l.id+'">Reject property only</button>'+landlord+both+'</div></details>';}
function listingCard(l){
 var removal=l.removalRequested?
  '<div class="removal-notice">⚠️ Removal requested'+(l.removalReason?' ('+esc(l.removalReason)+')':'')+
  ' — delete it below, or decline to keep the listing.</div>':'';
 var actions='';
 if(activeTab==='needs'&&!l.removalRequested){
  if(vsOf(l)==='pending')actions='<button data-action="approve-both" data-id="'+l.id+'">Approve both</button>';
  else if(l.status==='pending'&&l.verified)actions='<button data-action="approve" data-kind="listings" data-id="'+l.id+'">Approve listing</button>';
 }
 if(activeTab==='waiting'&&l.status==='pending')
  actions='<button class="secondary" data-action="approve" data-kind="listings" data-id="'+l.id+'">Approve listing only</button>';
 if(l.removalRequested)
  actions='<button class="decline-removal" data-action="decline-removal" data-kind="listings" data-id="'+l.id+'">Decline removal — keep listing</button>'+
  '<button class="delete" data-action="delete" data-kind="listings" data-id="'+l.id+'">Delete listing</button>';
 var v=l.verification;
 var details='<details><summary>View details</summary><div class="meta" style="margin-top:8px">'+
  'Phone: '+esc(l.phone)+'<br>Description: '+esc(l.description)+
  (l.related?'<br>Related links/info: '+esc(l.related):'')+
  '<br>Property media:<br>'+mediaLinks(l.media)+
  (v?'<br>Verification documents:<br>'+mediaLinks(v.documents)+
   '<br>Consent: '+(v.consent?'Yes':'No'):'')+
  '<br><span class="muted">Submitted '+esc(l.createdAt)+'</span></div>'+
  (l.removalRequested?'':'<div class="actions"><button class="delete" data-action="delete" data-kind="listings" data-id="'+l.id+'">Delete listing</button></div>')+'</details>';
 return '<article class="card"><strong>#'+l.id+' · '+esc(l.title||l.type)+' · '+esc(l.area)+'</strong>'+
 '<div class="meta">'+money(l.rent)+'/year'+(l.agreementFee?' · Agreement fee: '+money(l.agreementFee)+' · Total move-in: '+money(l.totalMoveIn):'')+' · Owner: '+esc(l.ownerName)+
 ' · <span class="muted">submitted '+esc(String(l.createdAt).slice(0,10))+'</span></div>'+
 '<div class="panels">'+propertyPanel(l)+landlordPanel(l)+'</div>'+removal+
 (actions?'<div class="actions">'+actions+'</div>':'')+
 (!l.removalRequested&&(activeTab==='needs'||activeTab==='waiting')?rejectMenu(l):'')+details+'</article>';}
function reportCard(r){
 return '<article class="card"><strong>Report #'+r.id+' · Listing #'+r.listing_id+'</strong><div class="meta">'+
 'Reason: '+esc(r.reason)+(r.details?'<br>Details: '+esc(r.details):'')+
 '<br><span class="muted">Submitted '+esc(r.created_at)+'</span></div></article>';}
function render(){
 document.getElementById('count-needs').textContent=allListings.filter(isNeeds).length;
 document.getElementById('count-waiting').textContent=allListings.filter(isWaiting).length;
 document.getElementById('count-all').textContent=allListings.length;
 document.getElementById('count-reports').textContent=allReports.filter(function(r){return r.status==='open';}).length;
 document.querySelectorAll('#tabs button').forEach(function(b){b.classList.toggle('active',b.dataset.tab===activeTab);});
 var items=tabItems();
 var pages=Math.max(1,Math.ceil(items.length/PAGE_SIZE));
 if(page>pages)page=pages;
 var slice=items.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE);
 var empty=activeTab==='needs'?'Nothing needs action. 🎉':activeTab==='waiting'?'Nobody is waiting on landlord verification.':
  activeTab==='reports'?'No open reports.':'No listings.';
 document.getElementById('queue').innerHTML=slice.length?
  slice.map(function(x){return activeTab==='reports'?reportCard(x):listingCard(x);}).join(''):
  '<p class="muted">'+empty+'</p>';
 document.getElementById('page-info').textContent=items.length?('Page '+page+' of '+pages+' · '+items.length+' item(s), oldest first'):'';
 document.getElementById('prev-page').disabled=page<=1;
 document.getElementById('next-page').disabled=page>=pages;}
async function load(){
 if(!token()){setStatus('Enter the admin token to load pending items.');return;}
 if(rememberInput.checked){localStorage.setItem('noagent_admin_token',token());sessionStorage.removeItem('noagent_admin_token');}
 else{localStorage.removeItem('noagent_admin_token');sessionStorage.setItem('noagent_admin_token',token());}
 setStatus('Loading…');
 try{
  var results=await Promise.all([api('/api/admin/listings'),api('/api/admin/reports')]);
  allListings=results[0].listings||[];allReports=results[1].reports||[];
  render();setStatus('Connected. Review queue loaded.','ok');
 }catch(e){setStatus(e.message,'err');}}
document.getElementById('connect').addEventListener('click',load);
document.getElementById('refresh').addEventListener('click',load);
document.getElementById('tabs').addEventListener('click',function(e){
 var b=e.target.closest('[data-tab]');if(!b)return;
 activeTab=b.dataset.tab;page=1;render();});
document.getElementById('search').addEventListener('input',function(e){query=e.target.value.trim();page=1;render();});
document.getElementById('prev-page').addEventListener('click',function(){if(page>1){page--;render();window.scrollTo(0,0);}});
document.getElementById('next-page').addEventListener('click',function(){page++;render();window.scrollTo(0,0);});
rememberInput.addEventListener('change',function(){
 if(!token())return;
 if(rememberInput.checked){localStorage.setItem('noagent_admin_token',token());sessionStorage.removeItem('noagent_admin_token');}
 else{localStorage.removeItem('noagent_admin_token');sessionStorage.setItem('noagent_admin_token',token());}});
document.getElementById('clear').addEventListener('click',function(){
 localStorage.removeItem('noagent_admin_token');sessionStorage.removeItem('noagent_admin_token');
 tokenInput.value='';rememberInput.checked=false;
 allListings=[];allReports=[];render();setStatus('Token cleared from this device.');});
document.addEventListener('click',async function(e){
 var media=e.target.closest('[data-media]');
 if(media){e.preventDefault();viewMedia(media.dataset.media);return;}
 var btn=e.target.closest('[data-action]');if(!btn)return;
 var action=btn.dataset.action,kind=btn.dataset.kind,id=btn.dataset.id;
 var confirmText=action==='delete'?'Delete this listing? It will be archived: hidden from the public, but the record is kept for admin.':
  action==='decline-removal'?'Decline this removal request? The listing stays live for tenants with contact restored.':
  action==='approve-both'?'Approve both the property and the landlord verification?':
  action==='reject-both'?'Reject both the property and the landlord verification?':
  action==='approve'?'Approve this item?':'Reject this item?';
 if(!confirm(confirmText))return;
 btn.disabled=true;setStatus(action==='delete'?'Archiving…':'Saving…');
 try{
  if(action==='delete')await api('/api/admin/listings/'+id,{method:'DELETE'});
  else if(action==='decline-removal')await api('/api/admin/listings/'+id+'/decline-removal',{method:'POST',body:'{}'});
  else if(action==='approve-both')await api('/api/admin/listings/'+id+'/approve-both',{method:'POST',body:'{}'});
  else if(action==='reject-both'){
   await api('/api/admin/listings/'+id+'/reject',{method:'POST',body:'{}'});
   await api('/api/admin/verifications/'+btn.dataset.vid+'/reject',{method:'POST',body:'{}'});}
  else await api('/api/admin/'+kind+'/'+id+'/'+action,{method:'POST',body:'{}'});
  setStatus('Saved.','ok');await load();
 }catch(err){btn.disabled=false;setStatus(err.message,'err');}});
if(token())load();
</script></body></html>`;

const getListing = id => db.prepare('SELECT * FROM listings WHERE id=?').get(id);
const canSeeListing = (req, row) => row && (isAdmin(req) ||
  (row.status !== 'deleted' && (row.status === 'approved' ||
    (authUser(req) && authUser(req).id === row.owner_id))));

// Admin delete is a soft delete: archive the record (hidden from public and
// owner) but keep listing, media, inspections, reports and verification
// links as evidence. Only an admin can do this.
function archiveListing(id) {
  db.prepare("UPDATE listings SET status='deleted', deleted_at=?, updated_at=? WHERE id=?")
    .run(now(), now(), id);
}

// ---- inspections: negotiation + message thread ----
function inspectionView(row) {
  const listing = getListing(row.listing_id);
  const messages = db.prepare(
    'SELECT sender_role AS role, body, created_at AS createdAt FROM inspection_messages WHERE inspection_id=? ORDER BY id')
    .all(row.id);
  return { id: row.id, listingId: row.listing_id, tenantName: row.name, tenantPhone: row.phone,
    requestedDate: row.date, status: row.status, counterStart: row.counter_start,
    counterEnd: row.counter_end, confirmedDate: row.confirmed_date,
    area: listing ? listing.area : '', type: listing ? listing.type : '',
    title: listing ? listingTitle(listing) : '', ownerName: listing ? listing.owner_name : '',
    messages, createdAt: row.created_at };
}
function addInspectionMessage(inspectionId, senderId, role, body) {
  const text = String(body || '').trim().slice(0, 1000);
  if (!text) return;
  db.prepare('INSERT INTO inspection_messages(inspection_id,sender_id,sender_role,body,created_at) VALUES(?,?,?,?,?)')
    .run(inspectionId, senderId || null, role, text, now());
}
const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));

// ---- routes ----
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/$/, '') || '/';
  const q = url.searchParams;
  const seg = p.split('/').filter(Boolean);
  if (req.method === 'OPTIONS') return send(res, 204, {});

  if (p === '/admin' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    return res.end(ADMIN_HTML);
  }

  if (p === '/' || p === '/health') {
    return send(res, 200, { ok: true, service: 'noagentapp-backend', time: now(),
      listings: db.prepare("SELECT COUNT(*) c FROM listings WHERE status!='deleted'").get().c });
  }

  // Auth
  if (p === '/api/auth/register' && req.method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim(), phone = String(b.phone || '').trim(), pw = String(b.password || '');
    if (!name || !phone || pw.length < 6) return err(res, 400, 'name, phone and password (min 6 chars) required');
    if (db.prepare('SELECT id FROM users WHERE phone=?').get(phone)) return err(res, 409, 'phone already registered');
    const info = db.prepare('INSERT INTO users(name,phone,password_hash,created_at) VALUES(?,?,?,?)')
      .run(name, phone, hashPassword(pw), now());
    const user = { id: Number(info.lastInsertRowid), name, phone };
    return send(res, 201, { user, token: issueToken(user.id) });
  }
  if (p === '/api/auth/login' && req.method === 'POST') {
    const b = await readBody(req);
    const row = db.prepare('SELECT * FROM users WHERE phone=?').get(String(b.phone || '').trim());
    if (!row || !checkPassword(String(b.password || ''), row.password_hash)) return err(res, 401, 'invalid phone or password');
    return send(res, 200, { user: { id: row.id, name: row.name, phone: row.phone }, token: issueToken(row.id) });
  }
  if (p === '/api/auth/me' && req.method === 'GET') {
    const u = authUser(req); if (!u) return err(res, 401, 'login required');
    return send(res, 200, { user: u });
  }

  // Listings search/list
  if (p === '/api/listings' && req.method === 'GET') {
    const where = [], args = [];
    if (q.get('mine') === '1') {
      const u = authUser(req); if (!u) return err(res, 401, 'login required');
      where.push('owner_id=?'); args.push(u.id);
      where.push("status!='deleted'");
    } else if (isAdmin(req) && q.get('status')) {
      where.push('status=?'); args.push(q.get('status'));
    } else if (isAdmin(req) && q.get('all') === '1') { /* all */ }
    else where.push("status='approved'");
    if (q.get('area')) { where.push('area=?'); args.push(q.get('area')); }
    if (q.get('type')) { where.push('type=?'); args.push(q.get('type')); }
    if (q.get('furnished')) { where.push('furnished=?'); args.push(q.get('furnished')); }
    if (q.get('bedrooms')) { const bn = Number(q.get('bedrooms'));
      if (bn >= 5) { where.push('bedrooms>=5'); } else { where.push('bedrooms=?'); args.push(bn); } }
    if (q.get('maxRent')) { where.push('rent<=?'); args.push(Number(q.get('maxRent'))); }
    if (q.get('minRent')) { where.push('rent>=?'); args.push(Number(q.get('minRent'))); }
    if (q.get('q')) { where.push('(description LIKE ? OR area LIKE ? OR type LIKE ?)');
      const like = `%${q.get('q')}%`; args.push(like, like, like); }
    const rows = db.prepare(`SELECT * FROM listings ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY id DESC LIMIT 200`).all(...args);
    return send(res, 200, { listings: rows.map(row => publicListing(row, req)) });
  }
  if (p === '/api/listings' && req.method === 'POST') {
    const u = authUser(req); if (!u) return err(res, 401, 'login required');
    const b = await readBody(req);
    const rent = Number(b.rent);
    if (!b.area || !b.type || !rent || rent <= 0) return err(res, 400, 'area, type and positive rent required');
    const stage = ['Completed', 'Under Construction'].includes(b.developmentStage) ? b.developmentStage : 'Completed';
    const furnishing = ['Furnished', 'Unfurnished'].includes(b.furnished) ? b.furnished : 'Unfurnished';
    const numOrNull = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 && v !== '' && v != null ? Math.round(n) : null; };
    const features = (Array.isArray(b.features) ? b.features : []).map(f => String(f).slice(0, 60)).slice(0, 30);
    let propertyType = String(b.type);
    let bedrooms = numOrNull(b.bedrooms);
    if (propertyType === '1 bedroom') { propertyType = 'Flat / Apartment'; if (bedrooms == null) bedrooms = 1; }
    if (propertyType === '2 bedroom') { propertyType = 'Flat / Apartment'; if (bedrooms == null) bedrooms = 2; }
    if (propertyType === 'Self-contained') propertyType = 'Self-Contained';
    if (propertyType === 'Single room') propertyType = 'Single Room';
    if (!PROPERTY_TYPES.includes(propertyType)) propertyType = 'Flat / Apartment';
    if (bedrooms == null && ['Self-Contained','Single Room'].includes(propertyType)) bedrooms = 1;
    const info = db.prepare(`INSERT INTO listings(owner_id,area,type,rent,furnished,description,phone,owner_name,related,status,verified,sample,created_at,updated_at,development_stage,bedrooms,bathrooms,floor_level,parking_spaces,water_supply,electricity,features,agreement_fee)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?,0,?,?,?,?,?,?,?,?,?,?,?)`).run(u.id, String(b.area), propertyType, rent,
      furnishing, String(b.description || ''), String(b.phone || u.phone),
      String(b.ownerName || u.name), String(b.related || ''), ownerIsVerified(u.id) ? 1 : 0, now(), now(),
      stage, bedrooms, numOrNull(b.bathrooms), String(b.floorLevel || '').slice(0, 40),
      numOrNull(b.parkingSpaces), String(b.waterSupply || '').slice(0, 60),
      String(b.electricity || '').slice(0, 60), JSON.stringify(features),
      Math.max(0, Math.round(Number(b.agreementFee) || 0)));
    const id = Number(info.lastInsertRowid);
    const savedMedia = [];
    for (const m of (Array.isArray(b.media) ? b.media : [])) {
      try { savedMedia.push(saveMedia({ listingId: id, ownerId: u.id, kind: m.kind || 'photo', filename: m.filename, mime: m.mime, dataBase64: m.dataBase64, category: m.category || '' })); }
      catch (e) { return err(res, 400, `media: ${e.message}`); }
    }
    // mainMediaIndex points into the submitted media array; fall back to first photo
    let mainMedia = null;
    const idx = Number(b.mainMediaIndex);
    if (Number.isInteger(idx) && savedMedia[idx] && savedMedia[idx].kind === 'photo') mainMedia = savedMedia[idx];
    if (!mainMedia) mainMedia = savedMedia.find(m => m.kind === 'photo') || null;
    if (mainMedia) db.prepare('UPDATE listings SET main_media_id=? WHERE id=?').run(mainMedia.id, id);
    return send(res, 201, { listing: publicListing(getListing(id), req) });
  }

  // Media download
  if (seg[0] === 'api' && seg[1] === 'media' && seg[2] && req.method === 'GET') {
    const m = db.prepare('SELECT * FROM media WHERE id=?').get(Number(seg[2]));
    if (!m) return err(res, 404, 'media not found');
    if (m.private) {
      const u = authUser(req);
      if (!isAdmin(req) && (!u || u.id !== m.owner_id)) return err(res, 403, 'private document');
    } else if (m.listing_id) {
      const row = getListing(m.listing_id);
      if (!canSeeListing(req, row)) return err(res, 403, 'not available');
    }
    if (!fs.existsSync(m.file_path)) return err(res, 404, 'file missing');
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      let start = range[1] ? Number(range[1]) : 0;
      let end = range[2] ? Number(range[2]) : m.size - 1;
      if (start > end || start >= m.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${m.size}`, 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }
      end = Math.min(end, m.size - 1);
      res.writeHead(206, { 'Content-Type': m.mime, 'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${m.size}`, 'Accept-Ranges': 'bytes',
        'Content-Disposition': `inline; filename="${m.filename}"`, 'Access-Control-Allow-Origin': '*' });
      return fs.createReadStream(m.file_path, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': m.mime, 'Content-Length': m.size, 'Accept-Ranges': 'bytes',
      'Content-Disposition': `inline; filename="${m.filename}"`, 'Access-Control-Allow-Origin': '*' });
    return fs.createReadStream(m.file_path).pipe(res);
  }

  // Verification submission (private)
  if (p === '/api/verifications' && req.method === 'POST') {
    const u = authUser(req); if (!u) return err(res, 401, 'login required');
    const b = await readBody(req);
    const nin = String(b.nin || '').replace(/\D/g, '');
    if (!b.fullName || nin.length !== 11) return err(res, 400, 'fullName and 11-digit nin required');
    if (!b.consent) return err(res, 400, 'consent required');
    let listingId = b.listingId ? Number(b.listingId) : null;
    if (!listingId) { const latest = latestListingForOwner(u.id); if (latest) listingId = latest.id; }
    if (listingId) {
      const row = getListing(listingId);
      if (!row) return err(res, 404, 'listing not found');
      if (row.owner_id !== u.id && !isAdmin(req)) return err(res, 403, 'not your listing');
    }
    const info = db.prepare(`INSERT INTO verifications(user_id,listing_id,full_name,nin_hash,nin_last4,phone_confirmed,consent,status,created_at)
      VALUES(?,?,?,?,?,?,?,'pending',?)`).run(u.id, listingId, String(b.fullName), ninHash(nin), nin.slice(-4),
      b.phoneConfirmed ? 1 : 0, 1, now());
    const vid = Number(info.lastInsertRowid);
    for (const d of (Array.isArray(b.documents) ? b.documents : [])) {
      try { saveMedia({ verificationId: vid, ownerId: u.id, kind: d.kind || 'document',
        filename: d.filename, mime: d.mime, dataBase64: d.dataBase64, isPrivate: 1 }); }
      catch (e) { return err(res, 400, `document: ${e.message}`); }
    }
    const row = db.prepare('SELECT * FROM verifications WHERE id=?').get(vid);
    return send(res, 201, { verification: publicVerification(row) });
  }
  if (p === '/api/verifications/me' && req.method === 'GET') {
    const u = authUser(req); if (!u) return err(res, 401, 'login required');
    const rows = db.prepare('SELECT * FROM verifications WHERE user_id=? ORDER BY id DESC').all(u.id);
    return send(res, 200, { verifications: rows.map(publicVerification) });
  }

  // Inspections: tenant list, landlord list, negotiation actions.
  if (p === '/api/inspections/me' && req.method === 'GET') {
    const u = authUser(req); if (!u) return err(res, 401, 'login required');
    const rows = db.prepare(
      'SELECT * FROM inspections WHERE user_id=? AND tenant_hidden=0 ORDER BY id DESC').all(u.id);
    return send(res, 200, { inspections: rows.map(inspectionView) });
  }
  if (p === '/api/inspections/landlord' && req.method === 'GET') {
    const u = authUser(req); if (!u) return err(res, 401, 'login required');
    const rows = db.prepare(`SELECT i.* FROM inspections i JOIN listings l ON l.id=i.listing_id
      WHERE l.owner_id=? AND i.landlord_hidden=0 ORDER BY i.id DESC`).all(u.id);
    return send(res, 200, { inspections: rows.map(inspectionView) });
  }
  {
    const im = p.match(/^\/api\/inspections\/(\d+)\/(respond|confirm|message|remove-from-list)$/);
    if (im && req.method === 'POST') {
      const u = authUser(req); if (!u) return err(res, 401, 'login required');
      const row = db.prepare('SELECT * FROM inspections WHERE id=?').get(Number(im[1]));
      if (!row) return err(res, 404, 'inspection not found');
      const listing = getListing(row.listing_id);
      const isTenant = row.user_id === u.id;
      const isLandlord = listing && listing.owner_id === u.id;
      if (!isTenant && !isLandlord) return err(res, 403, 'not your inspection');
      const action = im[2];
      const b = await readBody(req);
      if (action === 'remove-from-list') {
        // Each side tidies only their own list; the other side's record stays.
        if (isTenant) db.prepare('UPDATE inspections SET tenant_hidden=1 WHERE id=?').run(row.id);
        if (isLandlord) db.prepare('UPDATE inspections SET landlord_hidden=1 WHERE id=?').run(row.id);
        return send(res, 200, { removed: true });
      }
      if (action === 'message') {
        if (!String(b.body || '').trim()) return err(res, 400, 'message required');
        addInspectionMessage(row.id, u.id, isLandlord ? 'landlord' : 'tenant', b.body);
        // A new message brings the thread back to the other side's list.
        db.prepare(isLandlord
          ? 'UPDATE inspections SET tenant_hidden=0 WHERE id=?'
          : 'UPDATE inspections SET landlord_hidden=0 WHERE id=?').run(row.id);
        return send(res, 200, { inspection: inspectionView(db.prepare('SELECT * FROM inspections WHERE id=?').get(row.id)) });
      }
      if (action === 'respond') {
        if (!isLandlord) return err(res, 403, 'only the landlord can respond');
        if (b.action === 'accept') {
          db.prepare("UPDATE inspections SET status='confirmed', confirmed_date=date, tenant_hidden=0 WHERE id=?").run(row.id);
          addInspectionMessage(row.id, u.id, 'landlord', b.message || ('Inspection confirmed for ' + row.date + '.'));
        } else if (b.action === 'counter') {
          const start = String(b.start || ''), end = String(b.end || b.start || '');
          if (!validDate(start) || !validDate(end) || end < start)
            return err(res, 400, 'valid suggested date or date range required');
          db.prepare("UPDATE inspections SET status='countered', counter_start=?, counter_end=?, tenant_hidden=0 WHERE id=?")
            .run(start, end, row.id);
          addInspectionMessage(row.id, u.id, 'landlord',
            b.message || (start === end ? ('Please come on ' + start + ' instead.')
              : ('Please come any day between ' + start + ' and ' + end + '.')));
        } else return err(res, 400, 'action must be accept or counter');
        return send(res, 200, { inspection: inspectionView(db.prepare('SELECT * FROM inspections WHERE id=?').get(row.id)) });
      }
      if (action === 'confirm') {
        if (!isTenant) return err(res, 403, 'only the tenant can confirm');
        const date = String(b.date || '');
        if (!validDate(date)) return err(res, 400, 'valid date required');
        if (row.status === 'countered' && (date < row.counter_start || date > row.counter_end))
          return err(res, 400, 'choose a day within the landlord\'s suggested range');
        db.prepare("UPDATE inspections SET status='confirmed', confirmed_date=?, landlord_hidden=0 WHERE id=?")
          .run(date, row.id);
        addInspectionMessage(row.id, u.id, 'tenant', b.message || ('Confirmed — I will come on ' + date + '.'));
        return send(res, 200, { inspection: inspectionView(db.prepare('SELECT * FROM inspections WHERE id=?').get(row.id)) });
      }
    }
  }

  // Admin
  if (seg[0] === 'api' && seg[1] === 'admin') {
    if (!ADMIN_TOKEN) return err(res, 503, 'ADMIN_TOKEN not configured on server');
    if (!isAdmin(req)) return err(res, 401, 'admin token required');
    if (p === '/api/admin/listings' && req.method === 'GET') {
      const st = q.get('status');
      const rows = st ? db.prepare('SELECT * FROM listings WHERE status=? ORDER BY id DESC').all(st)
                      : db.prepare('SELECT * FROM listings ORDER BY id DESC').all();
      return send(res, 200, { listings: rows.map(row => publicListing(row, req)) });
    }
    if (p === '/api/admin/verifications' && req.method === 'GET') {
      const st = q.get('status');
      const rows = st ? db.prepare('SELECT * FROM verifications WHERE status=? ORDER BY id DESC').all(st)
                      : db.prepare('SELECT * FROM verifications ORDER BY id DESC').all();
      return send(res, 200, { verifications: rows.map(publicVerification) });
    }
    if (p === '/api/admin/reports' && req.method === 'GET') {
      return send(res, 200, { reports: db.prepare('SELECT * FROM reports ORDER BY id DESC').all() });
    }
    const dm = p.match(/^\/api\/admin\/listings\/(\d+)$/);
    if (dm && req.method === 'DELETE') {
      const id = Number(dm[1]);
      const row = getListing(id);
      if (!row) return err(res, 404, 'listing not found');
      archiveListing(id);
      return send(res, 200, { deleted: id, archived: true, listing: publicListing(getListing(id), req) });
    }
    const drm = p.match(/^\/api\/admin\/listings\/(\d+)\/decline-removal$/);
    if (drm && req.method === 'POST') {
      const id = Number(drm[1]);
      const row = getListing(id);
      if (!row) return err(res, 404, 'listing not found');
      // Declining keeps the listing: clear the request and restore a
      // rejected property to approved so contact/booking return.
      db.prepare("UPDATE listings SET removal_requested_at=NULL, removal_reason='', status=CASE WHEN status='rejected' THEN 'approved' ELSE status END, updated_at=? WHERE id=?")
        .run(now(), id);
      return send(res, 200, { listing: publicListing(getListing(id), req) });
    }
    const abm = p.match(/^\/api\/admin\/listings\/(\d+)\/approve-both$/);
    if (abm && req.method === 'POST') {
      const id = Number(abm[1]);
      const existing = getListing(id);
      if (!existing) return err(res, 404, 'listing not found');
      if (existing.status === 'deleted') return err(res, 409, 'listing is archived/deleted');
      // One click: approve the property and the landlord's pending verification.
      db.prepare("UPDATE listings SET status='approved', updated_at=? WHERE id=?").run(now(), id);
      const v = existing.owner_id ? db.prepare(
        "SELECT * FROM verifications WHERE user_id=? AND status='pending' ORDER BY id DESC LIMIT 1").get(existing.owner_id) : null;
      if (v) {
        db.prepare("UPDATE verifications SET status='approved', reviewed_at=?, listing_id=? WHERE id=?")
          .run(now(), v.listing_id || id, v.id);
        db.prepare("UPDATE listings SET verified=1, updated_at=? WHERE owner_id=? AND sample=0 AND status!='deleted'")
          .run(now(), existing.owner_id);
      }
      return send(res, 200, { listing: publicListing(getListing(id), req),
        verification: v ? publicVerification(db.prepare('SELECT * FROM verifications WHERE id=?').get(v.id)) : null });
    }
    const m = p.match(/^\/api\/admin\/(listings|verifications)\/(\d+)\/(approve|reject)$/);
    if (m && req.method === 'POST') {
      const [, kind, idS, action] = m; const id = Number(idS);
      const status = action === 'approve' ? 'approved' : 'rejected';
      if (kind === 'listings') {
        const existing = getListing(id);
        if (!existing) return err(res, 404, 'listing not found');
        if (existing.status === 'deleted') return err(res, 409, 'listing is archived/deleted');
        db.prepare('UPDATE listings SET status=?, updated_at=? WHERE id=?').run(status, now(), id);
        return send(res, 200, { listing: publicListing(getListing(id), req) });
      }
      const v = db.prepare('SELECT * FROM verifications WHERE id=?').get(id);
      if (!v) return err(res, 404, 'verification not found');
      let listingId = v.listing_id;
      if (!listingId) { const latest = latestListingForOwner(v.user_id); if (latest) listingId = latest.id; }
      db.prepare('UPDATE verifications SET status=?, reviewed_at=?, listing_id=? WHERE id=?').run(status, now(), listingId, id);
      if (action === 'approve') {
        // Verified owner: carry over to every current listing of this owner.
        db.prepare("UPDATE listings SET verified=1, updated_at=? WHERE owner_id=? AND sample=0 AND status!='deleted'")
          .run(now(), v.user_id);
      } else if (listingId && !ownerIsVerified(v.user_id)) {
        db.prepare('UPDATE listings SET verified=0, updated_at=? WHERE id=?').run(now(), listingId);
      }
      return send(res, 200, { verification: publicVerification(db.prepare('SELECT * FROM verifications WHERE id=?').get(id)) });
    }
    return err(res, 404, 'admin route not found');
  }

  // Listing by id + sub-resources
  const lm = p.match(/^\/api\/listings\/(\d+)(\/(media|inspections|reports|removal-request))?$/);
  if (lm) {
    const id = Number(lm[1]), sub = lm[3];
    const row = getListing(id);
    if (!sub && req.method === 'GET') {
      if (!canSeeListing(req, row)) return err(res, 404, 'listing not found');
      return send(res, 200, { listing: publicListing(row, req) });
    }
    if (!sub && req.method === 'DELETE') {
      // Delete is an admin-only privilege (evidence/fraud protection).
      // Landlords may mark rented or request removal instead.
      if (!row) return err(res, 404, 'listing not found');
      return err(res, 403, 'only an admin can delete a listing; mark it rented or request removal instead');
    }
    if (sub === 'removal-request' && req.method === 'POST') {
      const u = authUser(req);
      if (!row || row.status === 'deleted') return err(res, 404, 'listing not found');
      if (!u || u.id !== row.owner_id) return err(res, 403, 'not your listing');
      const b = await readBody(req);
      const action = String(b.action || 'removal');
      if (action === 'rented') {
        db.prepare("UPDATE listings SET status='rented', removal_requested_at=?, removal_reason='rented', updated_at=? WHERE id=?")
          .run(now(), now(), id);
      } else if (action === 'removal') {
        db.prepare("UPDATE listings SET removal_requested_at=?, removal_reason=?, updated_at=? WHERE id=?")
          .run(now(), String(b.reason || 'removal').slice(0, 200), now(), id);
      } else return err(res, 400, "action must be 'rented' or 'removal'");
      return send(res, 200, { listing: publicListing(getListing(id), req) });
    }
    if (!sub && req.method === 'PATCH') {
      const u = authUser(req);
      if (!row || row.status === 'deleted') return err(res, 404, 'listing not found');
      if (!isAdmin(req) && (!u || u.id !== row.owner_id)) return err(res, 403, 'not your listing');
      const b = await readBody(req);
      const fields = { area: 'area', type: 'type', rent: 'rent', furnished: 'furnished',
        description: 'description', phone: 'phone', related: 'related' };
      for (const [k, col] of Object.entries(fields)) {
        if (b[k] !== undefined) db.prepare(`UPDATE listings SET ${col}=?, updated_at=? WHERE id=?`)
          .run(k === 'rent' ? Number(b[k]) : String(b[k]), now(), id);
      }
      if (b.mainMediaId !== undefined) {
        const m = db.prepare('SELECT * FROM media WHERE id=? AND listing_id=?').get(Number(b.mainMediaId), id);
        if (!m || m.kind !== 'photo') return err(res, 400, 'mainMediaId must be a photo of this listing');
        db.prepare('UPDATE listings SET main_media_id=?, updated_at=? WHERE id=?').run(m.id, now(), id);
      }
      return send(res, 200, { listing: publicListing(getListing(id), req) });
    }
    if (sub === 'media' && req.method === 'POST') {
      const u = authUser(req);
      if (!row || row.status === 'deleted') return err(res, 404, 'listing not found');
      if (!isAdmin(req) && (!u || u.id !== row.owner_id)) return err(res, 403, 'not your listing');
      const b = await readBody(req);
      try {
        const media = saveMedia({ listingId: id, ownerId: row.owner_id, kind: b.kind || 'photo',
          filename: b.filename, mime: b.mime, dataBase64: b.dataBase64 });
        return send(res, 201, { media });
      } catch (e) { return err(res, 400, e.message); }
    }
    if (sub === 'inspections' && req.method === 'POST') {
      if (!row || row.status !== 'approved') return err(res, 404, 'listing not found');
      if (row.removal_requested_at) return err(res, 409, 'this property is temporarily unavailable');
      const b = await readBody(req);
      if (!b.name || !b.date) return err(res, 400, 'name and date required');
      if (!validDate(b.date)) return err(res, 400, 'valid date required');
      const u = authUser(req);
      if (!u) return err(res, 401, 'login required to book an inspection');
      if (row.owner_id === u.id) return err(res, 400, 'you cannot book an inspection for your own house');
      const info = db.prepare('INSERT INTO inspections(listing_id,user_id,name,phone,date,created_at) VALUES(?,?,?,?,?,?)')
        .run(id, u.id, String(b.name), String(b.phone || ''), String(b.date), now());
      const inspId = Number(info.lastInsertRowid);
      addInspectionMessage(inspId, u.id, 'tenant', b.message);
      return send(res, 201, { inspection: inspectionView(db.prepare('SELECT * FROM inspections WHERE id=?').get(inspId)) });
    }
    if (sub === 'inspections' && req.method === 'GET') {
      const u = authUser(req);
      if (!row) return err(res, 404, 'listing not found');
      if (!isAdmin(req) && (!u || u.id !== row.owner_id)) return err(res, 403, 'not your listing');
      return send(res, 200, { inspections: db.prepare('SELECT * FROM inspections WHERE listing_id=? ORDER BY id DESC').all(id) });
    }
    if (sub === 'reports' && req.method === 'POST') {
      if (!row) return err(res, 404, 'listing not found');
      const b = await readBody(req);
      if (!b.reason) return err(res, 400, 'reason required');
      const u = authUser(req);
      const info = db.prepare('INSERT INTO reports(listing_id,user_id,reason,details,created_at) VALUES(?,?,?,?,?)')
        .run(id, u ? u.id : null, String(b.reason), String(b.details || ''), now());
      return send(res, 201, { report: db.prepare('SELECT * FROM reports WHERE id=?').get(Number(info.lastInsertRowid)) });
    }
  }

  return err(res, 404, 'route not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    if (!res.headersSent) err(res, e.message === 'body too large' ? 413 : 400, e.message);
  });
});
if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`NoAgentApp backend on http://${HOST}:${PORT} db=${DB_PATH}`));
}
module.exports = { server, db };
