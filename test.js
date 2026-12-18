// End-to-end test: spawns server on a temp DB, exercises every endpoint group.
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'noagent-test-'));
const PORT = 18099;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
  DB_PATH: path.join(tmp, 'test.db'), UPLOAD_DIR: path.join(tmp, 'uploads'),
  ADMIN_TOKEN: 'test-admin-token', NIN_HASH_SECRET: 'test-secret' };
const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);

async function call(method, p, body, headers = {}) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: r.status, json, text };
}
const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');

(async () => {
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    let r = await call('GET', '/health');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.json.ok, true);
    assert.strictEqual(r.json.listings, 8, 'seeded 8 samples');
    console.log('ok health + seed');

    const adminPage = await fetch(BASE + '/admin');
    const adminHtml = await adminPage.text();
    assert.strictEqual(adminPage.status, 200);
    assert.match(adminPage.headers.get('content-type'), /text\/html/);
    assert.ok(adminHtml.includes('NoAgentApp Admin'));
    assert.ok(adminHtml.includes('sessionStorage'));
    assert.ok(adminHtml.includes('Remember me on this device'));
    assert.ok(adminHtml.includes('id="remember" type="checkbox"'));
    assert.ok(adminHtml.includes("localStorage.getItem('noagent_admin_token')"), 'remembered token loads on page open');
    assert.ok(adminHtml.includes("localStorage.setItem('noagent_admin_token',token())"), 'remember-me stores token in localStorage');
    assert.ok(adminHtml.includes("localStorage.removeItem('noagent_admin_token')"), 'clear/uncheck removes remembered token');
    assert.ok(adminHtml.includes("sessionStorage.removeItem('noagent_admin_token')"), 'clear removes session token too');
    assert.ok(adminHtml.includes('if(token())load();'), 'saved token auto-connects on load');
    assert.ok(adminHtml.includes('All listings'), 'admin page has all listings section');
    assert.ok(adminHtml.includes("api('/api/admin/listings')"), 'admin page loads all listings');
    assert.ok(adminHtml.includes('Delete listing'), 'admin page has delete buttons');
    assert.ok(adminHtml.includes('archived: hidden from the public'), 'admin delete asks archive confirm');
    assert.ok(adminHtml.includes('Removal requested'), 'admin page shows removal requests');
    assert.ok(adminHtml.includes('removal-notice'), 'removal notice is highlighted');
    assert.ok(adminHtml.includes('Decline removal'), 'admin page has decline removal button');
    assert.ok(adminHtml.includes("'/decline-removal'"), 'decline button calls endpoint');
    assert.ok(adminHtml.includes("api('/api/admin/listings/'+id,{method:'DELETE'})"), 'admin delete calls endpoint');
    assert.ok(adminHtml.includes('Verification NOT submitted'), 'admin shows not-submitted verification clearly');
    assert.ok(adminHtml.includes('Verification waiting'), 'admin shows pending verification clearly');
    assert.ok(adminHtml.includes('Needs action'), 'unified queue tab');
    assert.ok(adminHtml.includes('Waiting on landlord'), 'waiting tab');
    assert.ok(adminHtml.includes('Approve both'), 'one-click approve both');
    assert.ok(adminHtml.includes('/approve-both'), 'approve-both endpoint called');
    assert.ok(adminHtml.includes('Reject property only') && adminHtml.includes('Reject landlord only'), 'separate reject options');
    assert.ok(adminHtml.includes('Search name, phone, area'), 'admin search');
    assert.ok(adminHtml.includes('/api/admin/reports'));
    assert.ok(adminHtml.includes('X-Admin-Token'));
    assert.ok(adminHtml.includes('Approve') && adminHtml.includes('Reject'));
    assert.ok(!adminHtml.includes('test-admin-token'), 'admin token must not be embedded in page');
    console.log('ok admin page');

    r = await call('GET', '/api/listings?area=Ajegunle&maxRent=400000');
    assert.strictEqual(r.json.listings.length, 1);
    assert.strictEqual(r.json.listings[0].fees.agent, 0);
    r = await call('GET', '/api/listings?q=prepaid');
    assert.ok(r.json.listings.length >= 2);
    console.log('ok listings search/filters');

    r = await call('POST', '/api/auth/register', { name: 'Test Landlord', phone: '+2348012345678', password: 'secret123' });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    const token = r.json.token; const auth = { Authorization: `Bearer ${token}` };
    r = await call('POST', '/api/auth/register', { name: 'Dup', phone: '+2348012345678', password: 'secret123' });
    assert.strictEqual(r.status, 409);
    r = await call('POST', '/api/auth/login', { phone: '+2348012345678', password: 'wrong-pass' });
    assert.strictEqual(r.status, 401);
    r = await call('POST', '/api/auth/login', { phone: '+2348012345678', password: 'secret123' });
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/api/auth/me', undefined, auth);
    assert.strictEqual(r.json.user.name, 'Test Landlord');
    console.log('ok auth register/login/me');

    r = await call('POST', '/api/listings', { area: 'Amukoko', type: 'Self-contained', rent: 320000,
      description: 'Test house', agreementFee: 25000, developmentStage: 'Under Construction', furnished: 'Furnished',
      bedrooms: 2, bathrooms: 2, floorLevel: '1st Floor', parkingSpaces: 1,
      waterSupply: 'Borehole', electricity: 'Prepaid Meter', features: ['Tiled Floors', 'POP Ceiling'],
      mainMediaIndex: 1, media: [
        { kind: 'photo', category: 'Living Room', filename: 'room.png', mime: 'image/png', dataBase64: tinyPng },
        { kind: 'photo', category: 'Exterior / Front Elevation', filename: 'front.png', mime: 'image/png', dataBase64: tinyPng }] }, auth);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    const lid = r.json.listing.id;
    assert.strictEqual(r.json.listing.status, 'pending');
    assert.strictEqual(r.json.listing.media.length, 2);
    assert.strictEqual(r.json.listing.mainMediaId, r.json.listing.media[1].id, 'selected main picture stored');
    assert.strictEqual(r.json.listing.media[1].isMain, true);
    assert.strictEqual(r.json.listing.media[0].isMain, false);
    assert.strictEqual(r.json.listing.developmentStage, 'Under Construction');
    assert.strictEqual(r.json.listing.furnished, 'Furnished');
    assert.strictEqual(r.json.listing.bedrooms, 2);
    assert.deepStrictEqual(r.json.listing.features, ['Tiled Floors', 'POP Ceiling']);
    assert.strictEqual(r.json.listing.media[0].category, 'Living Room');
    assert.strictEqual(r.json.listing.media[1].category, 'Exterior / Front Elevation');
    console.log('ok uniform fields + photo categories');
    assert.strictEqual(r.json.listing.type, 'Self-Contained', 'legacy type normalized');
    const rBeds = await call('GET', '/api/listings?bedrooms=2');
    assert.ok(rBeds.json.listings.length && rBeds.json.listings.every(l => l.bedrooms === 2), 'bedrooms filter');
    assert.ok(rBeds.json.listings.some(l => l.title === '2 Bedroom Flat'), 'combined title from type + bedrooms');
    console.log('ok property type + bedrooms');
    assert.strictEqual(r.json.listing.agreementFee, 25000);
    assert.strictEqual(r.json.listing.fees.agreement, 25000);
    assert.strictEqual(r.json.listing.totalMoveIn, r.json.listing.rent + 25000);
    console.log('ok agreement fee in total move-in');
    r = await call('PATCH', `/api/listings/${lid}`, { mainMediaId: r.json.listing.media[0].id }, auth);
    assert.strictEqual(r.json.listing.media[0].isMain, true, 'main picture can be changed');
    r = await call('GET', '/api/listings');
    assert.ok(!r.json.listings.some(l => l.id === lid), 'pending listing hidden from public');
    r = await call('GET', `/api/listings/${lid}`, undefined, auth);
    assert.strictEqual(r.status, 200);
    r = await call('PATCH', `/api/listings/${lid}`, { rent: 300000 }, auth);
    assert.strictEqual(r.json.listing.rent, 300000);
    r = await call('POST', `/api/listings/${lid}/media`,
      { kind: 'video', filename: 'tour.mp4', mime: 'video/mp4', dataBase64: tinyPng }, auth);
    assert.strictEqual(r.status, 201);
    const mediaId = r.json.media.id;
    console.log('ok listing CRUD + media upload');

    const NIN = '12345678901';
    r = await call('POST', '/api/verifications', { listingId: lid, fullName: 'Test Landlord', nin: NIN,
      phoneConfirmed: true, consent: true,
      documents: [{ kind: 'id', filename: 'id.png', mime: 'image/png', dataBase64: tinyPng }] }, auth);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    const vid = r.json.verification.id;
    assert.strictEqual(r.json.verification.ninLast4, '8901');
    assert.ok(!r.text.includes(NIN), 'full NIN must never be returned');
    assert.ok(!('ninHash' in r.json.verification) && !('nin_hash' in r.json.verification));
    const docId = r.json.verification.documents[0].id;
    let mr = await fetch(`${BASE}/api/media/${docId}`);
    assert.strictEqual(mr.status, 403, 'private doc blocked without auth');
    mr = await fetch(`${BASE}/api/media/${docId}`, { headers: auth });
    assert.strictEqual(mr.status, 200, 'owner can fetch private doc');
    console.log('ok verification private (NIN hashed+last4 only)');

    const admin = { 'X-Admin-Token': 'test-admin-token' };
    r = await call('GET', '/api/listings?mine=1', undefined, auth);
    assert.strictEqual(r.json.listings.length, 1, 'owner can refresh own listing status');
    assert.strictEqual(r.json.listings[0].status, 'pending');
    assert.strictEqual(r.json.listings[0].verified, false);
    assert.strictEqual(r.json.listings[0].phone, '+2348012345678', 'owner still sees own phone');
    r = await call('GET', '/api/admin/verifications?status=pending', undefined, admin);
    assert.strictEqual(r.json.verifications.length, 1);
    assert.ok(!r.text.includes(NIN));
    r = await call('GET', '/api/admin/listings?status=pending', undefined, admin);
    assert.strictEqual(r.json.listings.length, 1);
    assert.strictEqual(r.json.listings[0].verificationStatus, 'pending', 'admin sees verification pending');
    assert.strictEqual(r.json.listings[0].phone, '+2348012345678', 'admin still sees phone');
    r = await call('GET', '/api/listings');
    assert.ok(r.json.listings.every(l => l.verificationStatus === null), 'public does not see verification status detail');
    // Listing approval alone is not enough to expose landlord contact.
    r = await call('POST', `/api/admin/listings/${lid}/approve`, {}, admin);
    assert.strictEqual(r.json.listing.status, 'approved');
    assert.strictEqual(r.json.listing.verified, false);
    r = await call('GET', '/api/listings');
    let publicListing = r.json.listings.find(l => l.id === lid);
    assert.ok(publicListing, 'approved listing public');
    assert.strictEqual(publicListing.phone, null, 'phone hidden until verified AND approved');
    r = await call('POST', `/api/admin/verifications/${vid}/approve`, {}, admin);
    assert.strictEqual(r.json.verification.status, 'approved');
    r = await call('GET', '/api/verifications/me', undefined, auth);
    assert.strictEqual(r.json.verifications[0].status, 'approved', 'owner can refresh verification status');
    r = await call('GET', '/api/listings?mine=1', undefined, auth);
    assert.strictEqual(r.json.listings[0].status, 'approved');
    assert.strictEqual(r.json.listings[0].verified, true);
    r = await call('GET', '/api/listings');
    publicListing = r.json.listings.find(l => l.id === lid);
    assert.strictEqual(publicListing.phone, '+2348012345678', 'phone visible after verified AND approved');
    mr = await fetch(`${BASE}/api/media/${mediaId}`);
    assert.strictEqual(mr.status, 200, 'public media served');
    r = await call('POST', `/api/admin/listings/${lid}/approve`, {}, {});
    assert.strictEqual(r.status, 401, 'admin requires token');
    console.log('ok admin approve listing+verification');

    // Verification without listingId auto-links to owner's latest listing.
    r = await call('POST', '/api/listings', { area: 'Amukoko', type: 'Self-contained', rent: 350000,
      description: 'Auto-link target', phone: '+2348012345678' }, auth);
    const lid2 = r.json.listing.id;
    r = await call('POST', '/api/verifications', { fullName: 'Test Landlord', nin: NIN,
      phoneConfirmed: true, consent: true, documents: [] }, auth);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    assert.strictEqual(r.json.verification.listingId, lid2, 'verification auto-linked to latest listing');
    assert.strictEqual(r.json.verification.listing.id, lid2, 'admin verification includes listing summary');
    const vid2 = r.json.verification.id;
    // Simulate legacy unlinked row (Listing: None), then approve.
    const { DatabaseSync } = require('node:sqlite');
    const tdb = new DatabaseSync(env.DB_PATH);
    tdb.prepare('UPDATE verifications SET listing_id=NULL WHERE id=?').run(vid2); tdb.close();
    r = await call('GET', '/api/admin/verifications?status=pending', undefined, admin);
    assert.strictEqual(r.json.verifications.find(v => v.id === vid2).listingId, null, 'legacy row unlinked before approve');
    r = await call('POST', `/api/admin/verifications/${vid2}/approve`, {}, admin);
    assert.strictEqual(r.json.verification.listingId, lid2, 'legacy verification linked on approve');
    r = await call('GET', `/api/listings/${lid2}`, undefined, auth);
    assert.strictEqual(r.json.listing.verified, true, 'legacy approve marks listing verified');
    console.log('ok verification auto-link + legacy approve links latest listing');

    // Verified-owner carry-over: a new listing from an already-verified owner
    // is verified at creation; approving the listing alone exposes contact,
    // with no new pending verification needed.
    r = await call('POST', '/api/listings', { area: 'Ajegunle', type: '1 bedroom', rent: 650000,
      description: 'Carry-over target', phone: '+2348012345678' }, auth);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    const lid3 = r.json.listing.id;
    assert.strictEqual(r.json.listing.verified, true, 'new listing inherits verified owner status');
    r = await call('GET', '/api/admin/verifications?status=pending', undefined, admin);
    assert.strictEqual(r.json.verifications.length, 0, 'no pending verification needed for verified owner');
    r = await call('POST', `/api/admin/listings/${lid3}/approve`, {}, admin);
    assert.strictEqual(r.json.listing.status, 'approved');
    assert.strictEqual(r.json.listing.verified, true);
    r = await call('GET', '/api/listings');
    publicListing = r.json.listings.find(l => l.id === lid3);
    assert.strictEqual(publicListing.phone, '+2348012345678', 'phone visible after listing approval alone');
    console.log('ok verified owner carries over to new listings');

    // Admin verification status: brand-new owner who never submitted verification.
    r = await call('POST', '/api/auth/register', { name: 'New Owner', phone: '+2348099999998', password: 'secret123' });
    const authNew = { Authorization: 'Bearer ' + r.json.token };
    r = await call('POST', '/api/listings', { area: 'Ajegunle', type: 'Self-contained', rent: 500000,
      description: 'No verification yet', phone: '+2348099999998' }, authNew);
    const lidNew = r.json.listing.id;
    assert.strictEqual(r.json.listing.verificationStatus, 'not submitted', 'owner sees verification not submitted');
    r = await call('POST', `/api/admin/listings/${lidNew}/approve`, {}, admin);
    assert.strictEqual(r.json.listing.verificationStatus, 'not submitted', 'approved listing still shows verification not submitted');
    assert.strictEqual(r.json.listing.verified, false);
    console.log('ok admin verification status not submitted');

    // Unified queue: approve both property + landlord verification in one call.
    r = await call('POST', '/api/verifications', { listingId: lidNew, fullName: 'New Owner', nin: NIN,
      phoneConfirmed: true, consent: true, documents: [] }, authNew);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    r = await call('GET', '/api/admin/listings', undefined, admin);
    const queued = r.json.listings.find(l => l.id === lidNew);
    assert.strictEqual(queued.verificationStatus, 'pending');
    assert.ok(queued.verification && queued.verification.id, 'queue card carries verification summary');
    r = await call('POST', `/api/admin/listings/${lidNew}/approve-both`, {}, admin);
    assert.strictEqual(r.json.listing.status, 'approved');
    assert.strictEqual(r.json.listing.verified, true, 'approve-both verifies owner');
    assert.strictEqual(r.json.verification.status, 'approved');
    console.log('ok approve both in one click');

    // Inspection negotiation: tenant requests + message, landlord counters
    // with a date range, tenant confirms a day inside it, both can message
    // and each can remove it from their own list only.
    r = await call('POST', `/api/listings/${lid}/inspections`,
      { name: 'Tenant One', phone: '+2348099999999', date: '2026-12-12',
        message: 'I would like to visit between 9am and 12 noon' }, authNew);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    const inspId = r.json.inspection.id;
    assert.strictEqual(r.json.inspection.status, 'requested');
    assert.strictEqual(r.json.inspection.messages[0].body,
      'I would like to visit between 9am and 12 noon');
    r = await call('GET', '/api/inspections/me', undefined, authNew);
    assert.strictEqual(r.json.inspections.length, 1);
    r = await call('GET', '/api/inspections/landlord', undefined, auth);
    assert.strictEqual(r.json.inspections.length, 1, 'landlord sees request');
    r = await call('POST', `/api/inspections/${inspId}/respond`,
      { action: 'counter', start: '2026-12-14', end: '2026-12-16',
        message: 'Any day between 14 and 16 December' }, auth);
    assert.strictEqual(r.json.inspection.status, 'countered');
    r = await call('POST', `/api/inspections/${inspId}/confirm`,
      { date: '2026-12-20' }, authNew);
    assert.strictEqual(r.status, 400, 'confirm outside range rejected');
    r = await call('POST', `/api/inspections/${inspId}/confirm`,
      { date: '2026-12-15', message: 'How do I get there from the Island?' }, authNew);
    assert.strictEqual(r.json.inspection.status, 'confirmed');
    assert.strictEqual(r.json.inspection.confirmedDate, '2026-12-15');
    r = await call('POST', `/api/inspections/${inspId}/message`,
      { body: 'Take a bus to Ajegunle, then ask for the street.' }, auth);
    assert.ok(r.json.inspection.messages.length >= 4, 'thread grows both sides');
    r = await call('POST', `/api/inspections/${inspId}/remove-from-list`, {}, authNew);
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/api/inspections/me', undefined, authNew);
    assert.strictEqual(r.json.inspections.length, 0, 'removed from tenant list');
    r = await call('GET', '/api/inspections/landlord', undefined, auth);
    assert.strictEqual(r.json.inspections.length, 1, 'landlord list unaffected');
    r = await call('POST', `/api/inspections/${inspId}/remove-from-list`, {}, auth);
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/api/inspections/landlord', undefined, auth);
    assert.strictEqual(r.json.inspections.length, 0, 'removed from landlord list');
    console.log('ok inspection negotiation + remove from my list');

    r = await call('POST', `/api/listings/${lid}/reports`, { reason: 'Wrong rent', details: 'test' });
    assert.strictEqual(r.status, 201);
    r = await call('GET', '/api/admin/reports', undefined, admin);
    assert.strictEqual(r.json.reports.length, 1);
    console.log('ok reports');

    // Admin can delete pending and approved listings; endpoint requires admin token.
    r = await call('POST', '/api/listings', { area: 'Ajegunle', type: '1 bedroom', rent: 400000,
      description: 'Pending to delete', media: [
        { kind: 'photo', filename: 'evidence.png', mime: 'image/png', dataBase64: tinyPng }] }, auth);
    assert.strictEqual(r.status, 201);
    const pendingDeleteId = r.json.listing.id;
    r = await call('DELETE', `/api/admin/listings/${pendingDeleteId}`, undefined, {});
    assert.strictEqual(r.status, 401, 'admin delete requires token');
    r = await call('DELETE', `/api/admin/listings/${pendingDeleteId}`, undefined, admin);
    assert.strictEqual(r.status, 200, 'admin deletes pending listing');
    assert.strictEqual(r.json.archived, true, 'admin delete archives, not erases');
    assert.strictEqual(r.json.listing.status, 'deleted');
    r = await call('GET', `/api/listings/${pendingDeleteId}`, undefined, auth);
    assert.strictEqual(r.status, 404, 'archived listing hidden from owner');
    r = await call('GET', '/api/listings', undefined, auth);
    assert.ok(!r.json.listings.some(l => l.id === pendingDeleteId), 'archived listing hidden from public');
    r = await call('GET', '/api/listings?mine=1', undefined, auth);
    assert.ok(!r.json.listings.some(l => l.id === pendingDeleteId), 'archived listing excluded from mine');
    r = await call('GET', '/api/admin/listings', undefined, admin);
    const archived = r.json.listings.find(l => l.id === pendingDeleteId);
    assert.ok(archived && archived.status === 'deleted', 'admin still sees archived record');
    assert.strictEqual(archived.media.length, 1, 'archived media record kept as evidence');
    assert.ok(archived.deletedAt, 'archived record has deletedAt');
    mr = await fetch(`${BASE}/api/media/${archived.media[0].id}`);
    assert.strictEqual(mr.status, 403, 'archived media hidden from public');
    mr = await fetch(`${BASE}/api/media/${archived.media[0].id}`, { headers: admin });
    assert.strictEqual(mr.status, 200, 'admin can still open archived media');
    r = await call('POST', '/api/listings', { area: 'Amukoko', type: '2 bedroom', rent: 700000,
      description: 'Approved to delete' }, auth);
    const approvedDeleteId = r.json.listing.id;
    r = await call('POST', `/api/admin/listings/${approvedDeleteId}/approve`, {}, admin);
    assert.strictEqual(r.json.listing.status, 'approved');
    r = await call('GET', '/api/admin/listings', undefined, admin);
    assert.ok(r.json.listings.some(l => l.id === approvedDeleteId && l.status === 'approved'),
      'all listings includes approved');
    r = await call('DELETE', `/api/admin/listings/${approvedDeleteId}`, undefined, admin);
    assert.strictEqual(r.status, 200, 'admin deletes approved listing');
    r = await call('GET', `/api/listings/${approvedDeleteId}`, undefined, auth);
    assert.strictEqual(r.status, 404);
    r = await call('GET', '/api/admin/listings?status=deleted', undefined, admin);
    assert.ok(r.json.listings.some(l => l.id === approvedDeleteId), 'deleted filter shows archive');
    r = await call('DELETE', '/api/admin/listings/999999', undefined, admin);
    assert.strictEqual(r.status, 404);
    console.log('ok admin delete archives pending+approved');

    // Delete is admin-only: owner and others get 403, listing survives.
    r = await call('POST', '/api/auth/register', { name: 'Other', phone: '+2348022222222', password: 'secret123' });
    const otherAuth = { Authorization: `Bearer ${r.json.token}` };
    r = await call('DELETE', `/api/listings/${lid}`, undefined, otherAuth);
    assert.strictEqual(r.status, 403, 'non-owner cannot delete');
    r = await call('DELETE', `/api/listings/${lid}`, undefined, auth);
    assert.strictEqual(r.status, 403, 'owner cannot delete own listing');
    assert.match(r.json.error, /only an admin can delete/);
    r = await call('DELETE', `/api/listings/${lid}`);
    assert.strictEqual(r.status, 403, 'unauthenticated cannot delete');
    r = await call('GET', `/api/listings/${lid}`, undefined, auth);
    assert.strictEqual(r.status, 200, 'listing survives owner delete attempt');
    console.log('ok owner delete blocked 403');

    // Landlord can request removal (admin reviews) and mark rented (hidden, kept).
    r = await call('POST', `/api/listings/${lid}/removal-request`, { action: 'removal' }, otherAuth);
    assert.strictEqual(r.status, 403, 'non-owner cannot request removal');
    r = await call('POST', `/api/listings/${lid}/removal-request`, { action: 'removal' }, auth);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.listing.removalRequested, true);
    assert.strictEqual(r.json.listing.status, 'approved', 'removal request alone does not hide/delete');
    r = await call('GET', '/api/listings');
    const unavail = r.json.listings.find(l => l.id === lid);
    assert.ok(unavail, 'removal-requested listing stays visible');
    assert.strictEqual(unavail.temporarilyUnavailable, true);
    assert.strictEqual(unavail.phone, null, 'landlord phone hidden while removal requested');
    r = await call('POST', `/api/listings/${lid}/inspections`, { name: 'Tenant', date: '2026-12-20' });
    assert.strictEqual(r.status, 409, 'inspection booking paused while removal requested');
    console.log('ok temporarily unavailable hides contact + booking');
    r = await call('GET', '/api/admin/listings', undefined, admin);
    assert.strictEqual(r.json.listings.find(l => l.id === lid).removalRequested, true,
      'admin sees removal request');
    // Admin can decline removal: request cleared, listing stays approved/public.
    r = await call('POST', `/api/admin/listings/${lid}/decline-removal`, {}, auth);
    assert.strictEqual(r.status, 401, 'decline removal requires admin token');
    r = await call('POST', `/api/admin/listings/${lid}/decline-removal`, {}, admin);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.listing.removalRequested, false, 'decline clears removal request');
    assert.strictEqual(r.json.listing.removalReason, '');
    assert.strictEqual(r.json.listing.status, 'approved', 'declined listing stays approved');
    r = await call('GET', '/api/listings');
    assert.ok(r.json.listings.some(l => l.id === lid), 'declined listing stays public');
    // Rejecting then declining removal restores the listing to approved.
    r = await call('POST', `/api/listings/${lid}/removal-request`, { action: 'removal' }, auth);
    r = await call('POST', `/api/admin/listings/${lid}/reject`, {}, admin);
    assert.strictEqual(r.json.listing.status, 'rejected');
    r = await call('POST', `/api/admin/listings/${lid}/decline-removal`, {}, admin);
    assert.strictEqual(r.json.listing.status, 'approved', 'decline removal restores rejected listing');
    assert.strictEqual(r.json.listing.removalRequested, false);
    r = await call('POST', '/api/admin/listings/999999/decline-removal', {}, admin);
    assert.strictEqual(r.status, 404);
    // Landlord can request again after a decline.
    r = await call('POST', `/api/listings/${lid}/removal-request`, { action: 'removal' }, auth);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.listing.removalRequested, true, 'can re-request after decline');
    console.log('ok admin decline removal');
    r = await call('POST', `/api/listings/${lid}/removal-request`, { action: 'bogus' }, auth);
    assert.strictEqual(r.status, 400);
    r = await call('POST', `/api/listings/${lid}/removal-request`, { action: 'rented' }, auth);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.listing.status, 'rented');
    r = await call('GET', '/api/listings');
    assert.ok(!r.json.listings.some(l => l.id === lid), 'rented listing hidden from public');
    r = await call('GET', `/api/listings/${lid}`, undefined, auth);
    assert.strictEqual(r.status, 200, 'rented record kept for owner');
    assert.strictEqual(r.json.listing.status, 'rented');
    r = await call('GET', '/api/admin/listings', undefined, admin);
    assert.ok(r.json.listings.some(l => l.id === lid && l.status === 'rented'),
      'rented record kept for admin');
    console.log('ok landlord removal request + mark rented');

    // ---- Payments (TEST MODE) ----
    r = await call('POST', '/api/auth/register', { name: 'Pay Landlord', phone: '+2348033333333', password: 'secret123' });
    const payLandlord = { Authorization: 'Bearer ' + r.json.token };
    const payLandlordId = r.json.user.id;
    r = await call('POST', '/api/listings', { area: 'Ajegunle', type: 'Flat / Apartment', bedrooms: 2,
      rent: 500000, agreementFee: 50000, description: 'Payment test house',
      scoutName: 'Scout Sam', scoutPhone: '+2348044444444' }, payLandlord);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    const payLid = r.json.listing.id;
    r = await call('POST', '/api/verifications', { listingId: payLid, fullName: 'Pay Landlord', nin: NIN,
      phoneConfirmed: true, consent: true, documents: [] }, payLandlord);
    assert.strictEqual(r.status, 201);
    r = await call('POST', `/api/admin/listings/${payLid}/approve-both`, {}, admin);
    assert.strictEqual(r.json.listing.verified, true);
    r = await call('GET', '/api/admin/payments', undefined, admin);
    assert.strictEqual(r.json.testMode, true);
    const bonus = r.json.scoutBonuses.find(b => b.listing_id === payLid);
    assert.ok(bonus && bonus.amount === 2000 && bonus.scout_name === 'Scout Sam',
      'scout bonus 2000 recorded on verified+approved scout listing');
    console.log('ok scout bonus recorded');

    r = await call('POST', '/api/auth/register', { name: 'Pay Tenant', phone: '+2348055555555', password: 'secret123' });
    const payTenant = { Authorization: 'Bearer ' + r.json.token };
    r = await call('POST', '/api/payments', { listingId: payLid }, payLandlord);
    assert.strictEqual(r.status, 400, 'landlord cannot pay own house');
    r = await call('POST', '/api/payments', { listingId: payLid }, payTenant);
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    let pay = r.json.payment;
    assert.strictEqual(pay.status, 'awaiting_payment');
    assert.strictEqual(pay.testMode, true);
    assert.strictEqual(pay.tenantTotal, 580000, 'tenant pays rent+agreement+30000');
    assert.strictEqual(pay.landlordShare, 490000, 'landlord 88% rent + agreement');
    assert.strictEqual(pay.platformShare, 90000, 'NoAgentApp 12% rent + 30000');
    r = await call('POST', `/api/payments/${pay.id}/test-checkout`, {}, payTenant);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    pay = r.json.payment;
    assert.strictEqual(pay.status, 'paid_held');
    assert.ok(pay.paidAt && pay.releaseAt, 'paid + auto-release dates set');
    assert.ok(pay.agreementText.includes('TENANCY AGREEMENT') && pay.agreementText.includes('TEST MODE'));
    assert.ok(pay.receiptText.includes('TOTAL PAID: ₦580,000'));
    r = await call('POST', '/api/payments', { listingId: payLid }, otherAuth);
    assert.strictEqual(r.status, 409, 'second payment blocked while held');
    r = await call('GET', '/api/payments/landlord', undefined, payLandlord);
    assert.strictEqual(r.json.payments.length, 1, 'landlord sees payment');
    assert.ok(r.json.payments[0].agreementText.includes('Pay Tenant'), 'landlord sees agreement');
    console.log('ok payment maths + held + agreement/receipt');

    // Dispute freezes auto-release even after day 5; admin refunds.
    r = await call('POST', `/api/payments/${pay.id}/key-handed-over`, {}, payLandlord);
    assert.strictEqual(r.json.payment.status, 'key_handed_over');
    r = await call('POST', `/api/payments/${pay.id}/dispute`, { reason: 'No keys given' }, payTenant);
    assert.strictEqual(r.json.payment.status, 'disputed');
    {
      const { DatabaseSync } = require('node:sqlite');
      const tdb2 = new DatabaseSync(env.DB_PATH);
      tdb2.prepare("UPDATE payments SET release_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(pay.id);
      tdb2.close();
    }
    r = await call('GET', '/api/payments/me', undefined, payTenant);
    assert.strictEqual(r.json.payments[0].status, 'disputed', 'dispute freezes auto-release past day 5');
    r = await call('POST', `/api/admin/payments/${pay.id}/decide`, { decision: 'refund' }, admin);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.payment.status, 'refunded');
    assert.strictEqual(r.json.payment.refundAmount, 480000, 'tenant refunded total minus 20% of rent');
    assert.strictEqual(r.json.payment.refundLandlordCharge, 50000);
    assert.strictEqual(r.json.payment.refundPlatformCharge, 50000);
    console.log('ok dispute freeze + admin refund maths');

    // Happy path: pay again, bank details, tenant confirms keys, payout
    // waits for bank-name match, admin confirms, payout ready.
    r = await call('POST', '/api/payments', { listingId: payLid }, payTenant);
    assert.strictEqual(r.status, 201, 'listing payable again after refund');
    pay = r.json.payment;
    r = await call('POST', `/api/payments/${pay.id}/test-checkout`, {}, payTenant);
    assert.strictEqual(r.json.payment.status, 'paid_held');
    r = await call('POST', '/api/payments/bank-details',
      { bankName: 'Test Bank', accountNumber: '0123456789', accountName: 'Pay Landlord' }, payLandlord);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.bankDetails.nameMatchConfirmed, false, 'match not confirmed yet');
    r = await call('POST', `/api/payments/${pay.id}/key-handed-over`, {}, payLandlord);
    assert.strictEqual(r.json.payment.status, 'key_handed_over');
    r = await call('POST', `/api/payments/${pay.id}/confirm-keys`, {}, payTenant);
    assert.strictEqual(r.json.payment.status, 'released');
    assert.ok(r.json.payment.tenantAckAt, 'tenant acknowledgement recorded');
    r = await call('GET', '/api/payments/landlord', undefined, payLandlord);
    let lp = r.json.payments.find(x => x.id === pay.id);
    assert.strictEqual(lp.payout.amount, 490000);
    assert.strictEqual(lp.payout.status, 'awaiting_bank_match', 'payout gated on bank name match');
    r = await call('POST', `/api/admin/landlords/${payLandlordId}/bank-match`, { confirmed: true }, admin);
    assert.strictEqual(r.json.nameMatchConfirmed, true);
    r = await call('GET', '/api/payments/landlord', undefined, payLandlord);
    lp = r.json.payments.find(x => x.id === pay.id);
    assert.strictEqual(lp.payout.status, 'ready_test_recorded', 'payout ready after match (test record)');
    assert.strictEqual(lp.bankNameMatchConfirmed, true);
    r = await call('GET', '/api/listings');
    assert.ok(!r.json.listings.some(l => l.id === payLid), 'released listing marked rented/hidden');
    console.log('ok key handover + confirm + bank-match payout gate');

    // Auto-release after 5 days with no dispute.
    r = await call('POST', '/api/listings', { area: 'Amukoko', type: 'Self-Contained', rent: 120000,
      description: 'Auto-release house' }, payLandlord);
    const autoLid = r.json.listing.id;
    assert.strictEqual(r.json.listing.verified, true, 'verified owner carry-over');
    r = await call('POST', `/api/admin/listings/${autoLid}/approve`, {}, admin);
    assert.strictEqual(r.json.listing.status, 'approved');
    r = await call('POST', '/api/payments', { listingId: autoLid }, payTenant);
    assert.strictEqual(r.json.payment.tenantTotal, 150000);
    assert.strictEqual(r.json.payment.landlordShare, 105600);
    assert.strictEqual(r.json.payment.platformShare, 44400);
    const autoPayId = r.json.payment.id;
    r = await call('POST', `/api/payments/${autoPayId}/test-checkout`, {}, payTenant);
    assert.strictEqual(r.json.payment.status, 'paid_held');
    r = await call('GET', '/api/payments/me', undefined, payTenant);
    assert.strictEqual(r.json.payments.find(x => x.id === autoPayId).status, 'paid_held',
      'not auto-released before day 5');
    {
      const { DatabaseSync } = require('node:sqlite');
      const tdb3 = new DatabaseSync(env.DB_PATH);
      tdb3.prepare("UPDATE payments SET release_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(autoPayId);
      tdb3.close();
    }
    r = await call('GET', '/api/payments/me', undefined, payTenant);
    assert.strictEqual(r.json.payments.find(x => x.id === autoPayId).status, 'released',
      'auto-released after day 5 with no dispute');
    console.log('ok auto-release timing');

    srv.kill();
    await new Promise(r2 => setTimeout(r2, 300));
    const dbBytes = fs.readFileSync(path.join(tmp, 'test.db')).toString('latin1');
    assert.ok(!dbBytes.includes(NIN), 'full NIN must not be stored in DB');
    assert.ok(!dbBytes.includes('secret123'), 'plaintext password must not be stored');
    console.log('ok secrets not stored in plaintext');
    console.log('\nALL TESTS PASSED');
  } catch (e) {
    console.error('TEST FAILED:', e.message); console.error(log);
    srv.kill(); process.exit(1);
  } finally {
    srv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
