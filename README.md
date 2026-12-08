# NoAgentApp Backend

Node.js standard library only — **no npm dependencies**. Uses `node:http` and
`node:sqlite` (requires Node ≥ 22.5; tested on Node 24). Data lives in a single
SQLite file plus an uploads folder, so it runs on any small VPS / PaaS with a
persistent disk.

## Run locally

```bash
cd backend
ADMIN_TOKEN=choose-a-long-secret NIN_HASH_SECRET=another-long-secret node server.js
# -> NoAgentApp backend on http://0.0.0.0:8080
curl http://127.0.0.1:8080/health
node test.js   # end-to-end test suite (temp DB, nothing persisted)
```

## Environment variables

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Listen port (hosts usually inject this) |
| `HOST` | `0.0.0.0` | Listen address |
| `DB_PATH` | `./data/noagentapp.db` | SQLite file — put on a **persistent disk** |
| `UPLOAD_DIR` | `./data/uploads` | Uploaded photos/videos/documents — persistent disk |
| `ADMIN_TOKEN` | *(unset = admin API disabled)* | Secret for admin endpoints (`X-Admin-Token` header) |
| `NIN_HASH_SECRET` | `dev-only-change-me` | HMAC key for hashing NINs — **must set in production** |
| `MAX_BODY_BYTES` | `20971520` (20 MB) | Max JSON body (media is sent base64) |

## API

Auth: `Authorization: Bearer <token>` from register/login. Admin:
`X-Admin-Token: <ADMIN_TOKEN>`.

| Method & path | Auth | Notes |
|---|---|---|
| `GET /health` | – | status + listing count |
| `POST /api/auth/register` `{name,phone,password}` | – | password scrypt-hashed |
| `POST /api/auth/login` `{phone,password}` | – | returns token |
| `GET /api/auth/me` | user | |
| `GET /api/listings?area=&type=&furnished=&minRent=&maxRent=&q=` | – | approved only; `?mine=1` = own listings |
| `POST /api/listings` | user | starts `pending`; optional `media:[{kind,filename,mime,dataBase64}]` |
| `GET /api/listings/:id` | –/owner/admin | pending listings visible only to owner/admin |
| `PATCH /api/listings/:id` | owner/admin | area/type/rent/furnished/description/phone/related |
| `DELETE /api/listings/:id` | owner/admin | |
| `POST /api/listings/:id/media` `{kind,filename,mime,dataBase64}` | owner/admin | photo/video/document |
| `GET /api/media/:id` | –/owner/admin | private (verification) docs need owner/admin |
| `POST /api/verifications` `{listingId,fullName,nin,phoneConfirmed,consent,documents:[...]}` | user | NIN stored **only** as HMAC hash + last 4; never returned |
| `GET /api/verifications/me` | user | last-4 only |
| `POST /api/listings/:id/inspections` `{name,phone,date}` | optional | free inspection booking |
| `GET /api/inspections/me` | user | my bookings |
| `GET /api/listings/:id/inspections` | owner/admin | bookings on my house |
| `POST /api/listings/:id/reports` `{reason,details}` | optional | |
| `GET /api/admin/listings?status=` | admin | |
| `POST /api/admin/listings/:id/approve` · `/reject` | admin | |
| `GET /api/admin/verifications?status=` | admin | NIN last-4 only |
| `POST /api/admin/verifications/:id/approve` · `/reject` | admin | approval sets listing `verified` |
| `GET /api/admin/reports` | admin | |

Sample listings (8, Ajeromi-Ifelodun) are seeded automatically when the
listings table is empty. They are flagged `sample:true`.

## Deploy (hosting step that remains)

The backend is **not deployed yet** — the APK points at the placeholder
`https://api.noagentapp.example` and falls back to offline samples until a
real URL exists. To go live:

1. Pick a host with a persistent disk + Node ≥ 22.5 (e.g. a small VPS, Fly.io
   volume, Render/Railway with disk). SQLite + local uploads need that disk;
   serverless/ephemeral hosts will lose data.
2. Copy this `backend/` folder, set `ADMIN_TOKEN` + `NIN_HASH_SECRET`
   (long random values), set `DB_PATH`/`UPLOAD_DIR` on the persistent disk.
3. Run `node server.js` behind HTTPS (host's TLS or a reverse proxy) —
   **HTTPS is mandatory** before real NINs/passwords are sent.
4. Point a domain/subdomain (e.g. `api.<yourdomain>`) at it, then set that URL
   in the app (see APK `index.html`: `API_BASE` / in-app API settings field)
   and rebuild the APK.
5. Back up `DB_PATH` + `UPLOAD_DIR` regularly.

## Security notes / before real users

- Real NIN handling needs NDPA (Nigeria Data Protection Act) compliance,
  consent records, access logging, and ideally verification via an approved
  NIMC-licensed provider rather than storing documents long-term.
- Add rate limiting + phone OTP (SMS provider) before public launch;
  current phone confirmation is a checkbox flag only.
- Rotate `ADMIN_TOKEN` if shared; admin endpoints can see verification docs.
