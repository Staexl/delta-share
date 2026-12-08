# How the phone talks to the PC

The PC serves three files, `GET /`, `/app.js` and `/style.css`, and a small JSON API. Nothing else is served by path.

Every `/api/` request carries `X-Delta-Key` (the 32 hex characters from the QR code) and `X-Delta-Device` (32 hex
characters the page made). Errors are `{"error": "..."}` with a fitting status; a wrong key is 401.

| Request | Body and result |
|---|---|
| `POST /api/hello` | `{"name"}` -> `{"state": "pending" \| "allowed" \| "denied" \| "busy", "pc", "theme"}` |
| `GET /api/state` | `{"state", "pc", "theme", "offers": [{"id","name","size"}], "messages": [{"id","from","text","time"}], "downloads": [{"offer","done","size","state"}]}` (lists only once allowed) |
| `POST /api/message` | `{"text"}` (up to 65536 bytes) -> `{"id"}` |
| `POST /api/upload` | `{"name","size","stamp"}` -> `{"id","offset"}`; the same name, size and time stamp resumes |
| `PUT /api/upload/{id}?offset=N` | raw bytes, at most 4 MiB -> `{"offset"}`, and `"done": true, "savedAs"` at the end |
| `POST /api/upload/{id}/cancel` | deletes the partial file |
| `POST /api/ticket/{offer}` | `{"url": "/d/..."}`, a download link for that one file, valid 10 minutes |
| `GET /d/{ticket}` | the file, with `Range` support |

The PC allows one phone at a time and forgets it after 30 seconds of silence.

## Safety rules (tested in `tests\test_server.py`)

- A new random key each time the app starts, compared in constant time. Ten wrong keys from one address lock it out
  for 10 minutes.
- Nothing moves until the person at the PC allows the phone.
- `Host` and `Origin` must be the server's own (against DNS rebinding and other sites).
- Limits on headers, bodies and pieces; at most 16 connections, at most 12 from one device; idle ones are closed.
- Received names are cleaned (no paths, reserved device names or hidden streams), never overwrite a file, and carry
  Windows' "from another computer" mark. Partial data stays in `.partial` until complete; free space is checked first.
- Only files you add are offered, and the phone can never name a path.

**The traffic is not encrypted.** Someone else on the same network could watch it, so use Delta Share on networks you
trust, such as your home Wi-Fi or your phone's hotspot.
