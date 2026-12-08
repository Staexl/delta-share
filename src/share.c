/* Delta Share server engine: state, threads and the HTTP routes. See share.h and docs\CONTRACT.md.

   Locking: `lock` guards all state and is never held while calling out or doing socket I/O. `event_lock` only
   serialises the event callback and is never taken while `lock` is held. */
#include "http.h"          /* winsock2.h must come before windows.h */
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <bcrypt.h>
#include <process.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "json.h"
#include "names.h"
#include "share.h"

/* The test build shortens these; the real values are the contract's. */
#ifndef SHARE_GONE_MS
#define SHARE_GONE_MS 30000u
#endif
#ifndef SHARE_TICKET_MS
#define SHARE_TICKET_MS 600000u
#endif
#ifndef SHARE_LOCKOUT_MS
#define SHARE_LOCKOUT_MS 600000u
#endif

#define MAX_CONNECTIONS 16
#define MAX_PER_ADDRESS 12    /* one device may not take every connection: the phone must still get through */
#define MAX_SLOTS (MAX_CONNECTIONS + 8)   /* the extra ones only tell a sender that the PC is busy */
#define MAX_UNFINISHED 1024
#define MAX_OFFERS 1024
#define MAX_TICKETS 256
#define MAX_KNOWN 32
#define MAX_PEERS 64
#define MAX_MESSAGES 50
#define MAX_JSON 65536u
#define MAX_MESSAGE_JSON (512u * 1024)    /* 64 KiB of text can grow six-fold when escaped */
#define MAX_CHUNK (4u * 1024 * 1024)
#define BLOCK (256 * 1024)
#define CHUNK_LIMIT_MS 600000u
#define FREE_MARGIN (100ull * 1024 * 1024)
#define PROGRESS_MS 250u
#define MAX_SIZE 9007199254740991.0       /* largest integer JSON numbers carry exactly */
#define JSON_TYPE "application/json; charset=utf-8"

typedef enum { UNDECIDED, ALLOWED, DENIED } Decision;

typedef struct { char id[33]; wchar_t name[65]; Decision decision; ULONGLONG seen; } Known;
typedef struct { int id; wchar_t *path, *name; uint64_t size; } Offer;
typedef struct { char token[33], device[33]; int offer; ULONGLONG made, reported; } Ticket;
/* A download the phone can show: its browser reports no progress, so the PC does. */
typedef struct { char device[33]; int offer; uint64_t done, size; const wchar_t *state; ULONGLONG updated; } Fetch;
#define MAX_FETCHES 8
#define FETCH_LINGER_MS 3000      /* a finished one stays long enough for the next poll to see it */
#define FETCH_STALE_MS 15000      /* a part that ended without finishing the file */
typedef struct { uint32_t address; int wrong; ULONGLONG until, seen; } Peer;
typedef struct { int id; int from_phone; wchar_t *text; uint64_t time; } Message;
typedef struct {
    int id;
    char device[33];
    wchar_t *raw, *partial;
    wchar_t name[NAME_LIMIT + 1], saved[NAME_LIMIT + 1];
    uint64_t size, have;
    int64_t stamp;                        /* the phone's lastModified, when it sent one */
    int has_stamp, busy, done;
    unsigned generation;                  /* bumped to make the current writer let go */
    ULONGLONG reported;
} Upload;

typedef struct { HANDLE thread; uint32_t address; } Slot;

struct Share {
    CRITICAL_SECTION lock, event_lock;
    volatile LONG stopping;
    SOCKET listener;
    HANDLE acceptor;
    Slot slots[MAX_SLOTS];
    wchar_t *save_dir, *partial_dir, *web_dir, *shown_dir;
    char ip[16], host[32], origin[40], key[33];
    wchar_t pc[64];
    const wchar_t *theme;                  /* one of the four family themes; the phone follows it */
    unsigned short port;
    ShareEvent on_event;
    void *context;

    char current[33];                     /* the one phone, "" when nobody */
    ULONGLONG current_seen;
    int current_active;                   /* transfers keeping it present */
    unsigned epoch;                       /* bumped when the phone is denied or forgotten */
    char last_allowed[33];

    Known known[MAX_KNOWN];
    Offer *offers[MAX_OFFERS];            /* the first offer_count entries, in the order they were added */
    int offer_count, next_offer;
    Ticket tickets[MAX_TICKETS];
    Fetch fetches[MAX_FETCHES];
    Peer peers[MAX_PEERS];
    Message messages[MAX_MESSAGES];
    int message_count, next_message;
    Upload **uploads;                     /* grows; finished ones are kept for the whole session */
    int upload_count, upload_room, next_upload;
};

/* ---------------------------------------------------------------- small helpers */

static void enter(Share *s) { EnterCriticalSection(&s->lock); }
static void leave(Share *s) { LeaveCriticalSection(&s->lock); }

static int random_hex(char out[33]) {
    unsigned char bytes[16];
    if (BCryptGenRandom(NULL, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG)) return 0;
    for (int i = 0; i < 16; ++i) snprintf(out + i * 2, 3, "%02x", bytes[i]);
    return 1;
}

static int is_hex32(const char *text) {
    return text && strlen(text) == 32 && strspn(text, "0123456789abcdefABCDEF") == 32;
}

static int same_secret(const char *given, const char *secret) {
    if (strlen(given) != 32) return 0;
    unsigned char difference = 0;
    for (int i = 0; i < 32; ++i) difference |= (unsigned char)(given[i] ^ secret[i]);
    return !difference;
}

static wchar_t *widen(const char *text, int length) {
    int count = length ? MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, length, NULL, 0) : 0;
    if (length && !count) return NULL;
    wchar_t *wide = malloc(((size_t)count + 1) * sizeof(wchar_t));
    if (!wide) return NULL;
    if (count) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, length, wide, count);
    wide[count] = 0;
    return wide;
}

static char *narrow(const wchar_t *text) {
    int count = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
    if (!count) return NULL;
    char *bytes = malloc((size_t)count);
    if (bytes) WideCharToMultiByte(CP_UTF8, 0, text, -1, bytes, count, NULL, NULL);
    return bytes;
}

static char *take_utf8(JsonOut *out) {
    wchar_t *wide = jo_take(out);
    char *bytes = wide ? narrow(wide) : NULL;
    free(wide);
    return bytes;
}

/* Absolute path with the \\?\ prefix, so long names work. */
static wchar_t *long_path(const wchar_t *path) {
    DWORD count = GetFullPathNameW(path, 0, NULL, NULL);
    if (!count) return NULL;
    wchar_t *full = malloc((count + 1) * sizeof(wchar_t));
    wchar_t *out = malloc((count + 9) * sizeof(wchar_t));
    if (!full || !out || !GetFullPathNameW(path, count + 1, full, NULL)) { free(full); free(out); return NULL; }
    size_t length = wcslen(full);
    while (length > 3 && full[length - 1] == L'\\') full[--length] = 0;
    if (!wcsncmp(full, L"\\\\?\\", 4)) wcscpy(out, full);
    else if (!wcsncmp(full, L"\\\\", 2)) swprintf(out, count + 9, L"\\\\?\\UNC\\%ls", full + 2);
    else swprintf(out, count + 9, L"\\\\?\\%ls", full);
    free(full);
    return out;
}

static int make_folders(const wchar_t *path) {
    wchar_t *copy = _wcsdup(path);
    if (!copy) return 0;
    for (wchar_t *c = copy + 4; *c; ++c) {
        if (*c != L'\\') continue;
        *c = 0;
        CreateDirectoryW(copy, NULL);      /* drive and share roots simply fail */
        *c = L'\\';
    }
    CreateDirectoryW(copy, NULL);
    DWORD attributes = GetFileAttributesW(copy);
    free(copy);
    return attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY);
}

static uint64_t now_ms(void) {
    FILETIME now;
    GetSystemTimeAsFileTime(&now);
    uint64_t ticks = ((uint64_t)now.dwHighDateTime << 32) | now.dwLowDateTime;
    return ticks / 10000 - 11644473600000ull;
}

/* ---------------------------------------------------------------- events */

static void emit(Share *s, JsonOut *out) {
    char *json = take_utf8(out);
    if (json && s->on_event && !InterlockedCompareExchange(&s->stopping, 0, 0)) {
        EnterCriticalSection(&s->event_lock);
        s->on_event(s->context, json);
        LeaveCriticalSection(&s->event_lock);
    }
    free(json);
}

static void begin_event(JsonOut *out, const wchar_t *name) {
    jo_init(out);
    jo_begin_object(out);
    jo_kstring(out, L"event", name);
}

static void emit_device(Share *s, const wchar_t *event, const char *device, const wchar_t *name) {
    JsonOut out;
    begin_event(&out, event);
    jo_key(&out, L"device");
    jo_string_utf8(&out, device);
    if (name) jo_kstring(&out, L"name", name);
    jo_end_object(&out);
    emit(s, &out);
}

static void emit_offers(Share *s) {
    JsonOut out;
    begin_event(&out, L"offers");
    jo_end_object(&out);
    emit(s, &out);
}

typedef struct { int id; wchar_t name[NAME_LIMIT + 1], saved[NAME_LIMIT + 1]; uint64_t size, done; } Progress;

static void progress_of(const Upload *upload, Progress *p) {
    p->id = upload->id;
    p->size = upload->size;
    p->done = upload->have;
    wcscpy(p->name, upload->name);
    wcscpy(p->saved, upload->saved);
}

static void emit_upload(Share *s, const Progress *p, const wchar_t *state) {
    JsonOut out;
    begin_event(&out, L"upload");
    jo_kint(&out, L"id", p->id);
    jo_kstring(&out, L"name", p->name);
    jo_ku64(&out, L"size", p->size);
    jo_ku64(&out, L"done", p->done);
    jo_kstring(&out, L"state", state);
    jo_key(&out, L"savedAs");
    if (p->saved[0]) {
        wchar_t *full = malloc((wcslen(s->shown_dir) + NAME_LIMIT + 2) * sizeof(wchar_t));
        if (full) swprintf(full, wcslen(s->shown_dir) + NAME_LIMIT + 2, L"%ls\\%ls", s->shown_dir, p->saved);
        jo_string(&out, full ? full : p->saved);
        free(full);
    } else jo_string(&out, L"");
    jo_end_object(&out);
    emit(s, &out);
}

static void emit_download(Share *s, int offer, uint64_t done, uint64_t size, const wchar_t *state) {
    JsonOut out;
    begin_event(&out, L"download");
    jo_kint(&out, L"offer", offer);
    jo_ku64(&out, L"done", done);
    jo_ku64(&out, L"size", size);
    jo_kstring(&out, L"state", state);
    jo_end_object(&out);
    emit(s, &out);
}

/* ---------------------------------------------------------------- the phone (call with `lock` held) */

typedef struct { const wchar_t *event; char device[33]; wchar_t name[65]; } Notice;

static void post(Share *s, const Notice *notice) {
    if (notice->event) emit_device(s, notice->event, notice->device, wcscmp(notice->event, L"request") ? NULL : notice->name);
}

static void set_notice(Notice *notice, const wchar_t *event, const Known *known) {
    notice->event = event;
    memcpy(notice->device, known->id, 33);
    wcscpy(notice->name, known->name);
}

static Known *known_find(Share *s, const char *id) {
    for (int i = 0; i < MAX_KNOWN; ++i) if (s->known[i].id[0] && !strcmp(s->known[i].id, id)) return &s->known[i];
    return NULL;
}

static Known *known_add(Share *s, const char *id) {
    Known *slot = NULL;
    for (int i = 0; i < MAX_KNOWN; ++i) {
        Known *known = &s->known[i];
        if (!known->id[0]) { slot = known; break; }
        if (strcmp(known->id, s->current) && (!slot || known->seen < slot->seen)) slot = known;
    }
    memset(slot, 0, sizeof(*slot));
    memcpy(slot->id, id, 33);
    wcscpy(slot->name, L"Phone");
    return slot;
}

static void clear_messages(Share *s) {
    for (int i = 0; i < s->message_count; ++i) free(s->messages[i].text);
    s->message_count = 0;
}

/* A different phone must not see the previous one's conversation or use its download links. */
static void became_allowed(Share *s, const char *id) {
    if (s->last_allowed[0] && strcmp(s->last_allowed, id)) clear_messages(s);
    memcpy(s->last_allowed, id, 33);
    for (int i = 0; i < MAX_TICKETS; ++i) if (strcmp(s->tickets[i].device, id)) s->tickets[i].token[0] = 0;
}

static void drop_current(Share *s) {
    s->current[0] = 0;
    s->current_active = 0;
}

/* Gives the free slot to this device. Only hello does this: a phone that left or was forgotten says hello again. */
static void claim(Share *s, Known *known, Notice *notice) {
    if (s->current[0] || known->decision == DENIED) return;
    memcpy(s->current, known->id, 33);
    s->current_seen = GetTickCount64();
    s->current_active = 0;
    set_notice(notice, L"request", known);
}

static const wchar_t *state_of(Share *s, const char *id) {
    Known *known = known_find(s, id);
    if (known && known->decision == DENIED) return L"denied";
    if (s->current[0] && strcmp(s->current, id)) return L"busy";
    return known && known->decision == ALLOWED && s->current[0] ? L"allowed" : L"pending";
}

static int is_allowed(Share *s, const char *id) { return !wcscmp(state_of(s, id), L"allowed"); }

/* Keeps the phone present while a transfer of its own runs. Returns the epoch to pass to transfer_end. */
static unsigned transfer_begin(Share *s, const char *id, int *counted) {
    *counted = s->current[0] && !strcmp(s->current, id);
    if (*counted) { ++s->current_active; s->current_seen = GetTickCount64(); }
    return s->epoch;
}

static void transfer_end(Share *s, const char *id, int counted, unsigned epoch) {
    if (!counted || epoch != s->epoch || strcmp(s->current, id)) return;
    if (s->current_active > 0) --s->current_active;
    s->current_seen = GetTickCount64();
}

static void expire_phone(Share *s) {
    Notice notice = { 0 };
    enter(s);
    if (s->current[0] && !s->current_active && GetTickCount64() - s->current_seen > SHARE_GONE_MS) {
        notice.event = L"left";
        memcpy(notice.device, s->current, 33);
        Known *known = known_find(s, s->current);
        if (known) known->decision = UNDECIDED;
        drop_current(s);
    }
    leave(s);
    post(s, &notice);
}

/* ---------------------------------------------------------------- wrong keys */

static Peer *peer_find(Share *s, uint32_t address) {
    for (int i = 0; i < MAX_PEERS; ++i) if (s->peers[i].seen && s->peers[i].address == address) return &s->peers[i];
    return NULL;
}

static int locked_out(Share *s, uint32_t address) {
    int result = 0;
    enter(s);
    Peer *peer = peer_find(s, address);
    if (peer && peer->until) {
        if (GetTickCount64() < peer->until) result = 1;
        else peer->until = 0, peer->wrong = 0;
    }
    leave(s);
    return result;
}

static void wrong_key(Share *s, uint32_t address) {
    enter(s);
    Peer *peer = peer_find(s, address);
    if (!peer) {
        peer = &s->peers[0];
        for (int i = 1; i < MAX_PEERS; ++i) if (s->peers[i].seen < peer->seen) peer = &s->peers[i];
        memset(peer, 0, sizeof(*peer));
        peer->address = address;
    }
    peer->seen = GetTickCount64() + 1;
    if (++peer->wrong >= 10) peer->until = GetTickCount64() + SHARE_LOCKOUT_MS;
    leave(s);
}

/* ---------------------------------------------------------------- request bodies and replies */

static void send_json(Conn *conn, int status, JsonOut *out) {
    char *json = take_utf8(out);
    if (json) http_reply(conn, status, JSON_TYPE, json, strlen(json));
    else http_error(conn, 500, "The computer ran out of memory.");
    free(json);
}

static int send_continue(Conn *conn) {
    if (!conn->expect || _stricmp(conn->expect, "100-continue")) return 1;
    return http_send(conn, "HTTP/1.1 100 Continue\r\n\r\n", 25);
}

/* Reads and parses a JSON object body. Answers the request itself when it returns NULL. */
static JsonValue *read_json(Conn *conn, unsigned limit) {
    if (conn->length > limit) { http_error(conn, 413, "That request is too large."); return NULL; }
    if (!send_continue(conn)) return NULL;
    char *body = malloc((size_t)conn->length + 1);
    if (!body) { http_error(conn, 500, "The computer ran out of memory."); return NULL; }
    size_t used = 0;
    ULONGLONG deadline = GetTickCount64() + SHARE_IDLE_MS;
    while (used < conn->length) {
        int got = http_read_body(conn, body + used, (int)(conn->length - used), deadline);
        if (got <= 0) { free(body); return NULL; }
        used += (size_t)got;
    }
    wchar_t *wide = memchr(body, 0, used) ? NULL : widen(body, (int)used);
    free(body);
    JsonValue *root = wide ? json_parse(wide) : NULL;
    free(wide);
    if (!root || root->type != JSON_OBJECT) {
        json_free(root);
        http_error(conn, 400, "The request was not valid JSON.");
        return NULL;
    }
    return root;
}

/* ---------------------------------------------------------------- hello, state, messages */

static void route_hello(Share *s, Conn *conn) {
    JsonValue *body = read_json(conn, MAX_JSON);
    if (!body) return;
    const wchar_t *given = json_text(body, L"name", L"");
    wchar_t name[65];
    size_t used = 0;
    for (; *given && used < 64; ++given) if (*given >= 0x20 && !(*given >= 0x7f && *given <= 0x9f)) name[used++] = *given;
    if (used && name[used - 1] >= 0xd800 && name[used - 1] <= 0xdbff) --used;
    name[used] = 0;
    json_free(body);

    Notice notice = { 0 };
    enter(s);
    Known *known = known_find(s, conn->device);
    if (!known) known = known_add(s, conn->device);
    if (used) wcscpy(known->name, name);
    known->seen = GetTickCount64();
    /* The page only says hello again after a refusal or a disconnect when its user asks to: ask the owner again. */
    if (known->decision != ALLOWED) known->decision = UNDECIDED;
    claim(s, known, &notice);
    leave(s);
    post(s, &notice);                      /* the owner's answer may arrive during this call */

    JsonOut out;
    jo_init(&out);
    jo_begin_object(&out);
    enter(s);
    jo_kstring(&out, L"state", state_of(s, conn->device));
    jo_kstring(&out, L"theme", s->theme);
    leave(s);
    jo_kstring(&out, L"pc", s->pc);
    jo_end_object(&out);
    send_json(conn, 200, &out);
}

/* Records where one of this phone's downloads stands (lock held). */
static void fetch_note(Share *s, const char *device, int offer, uint64_t done, uint64_t size, const wchar_t *state) {
    Fetch *slot = NULL;
    for (int i = 0; i < MAX_FETCHES; ++i)
        if (s->fetches[i].offer == offer && !strcmp(s->fetches[i].device, device)) { slot = &s->fetches[i]; break; }
    for (int i = 0; !slot && i < MAX_FETCHES; ++i) if (!s->fetches[i].offer) slot = &s->fetches[i];
    if (!slot) {
        slot = &s->fetches[0];
        for (int i = 1; i < MAX_FETCHES; ++i) if (s->fetches[i].updated < slot->updated) slot = &s->fetches[i];
    }
    snprintf(slot->device, sizeof(slot->device), "%s", device);
    slot->offer = offer;
    slot->done = done;
    slot->size = size;
    slot->state = state;
    slot->updated = GetTickCount64();
}

static void write_fetches(Share *s, const char *device, JsonOut *out) {
    ULONGLONG now = GetTickCount64();
    jo_key(out, L"downloads");
    jo_begin_array(out);
    for (int i = 0; i < MAX_FETCHES; ++i) {
        Fetch *fetch = &s->fetches[i];
        if (!fetch->offer || strcmp(fetch->device, device)) continue;
        if (now - fetch->updated > (wcscmp(fetch->state, L"active") ? FETCH_LINGER_MS : FETCH_STALE_MS)) { fetch->offer = 0; continue; }
        jo_begin_object(out);
        jo_kint(out, L"offer", fetch->offer);
        jo_ku64(out, L"done", fetch->done);
        jo_ku64(out, L"size", fetch->size);
        jo_kstring(out, L"state", fetch->state);
        jo_end_object(out);
    }
    jo_end_array(out);
}

static void write_offers(Share *s, JsonOut *out, int with_path) {
    jo_key(out, L"offers");
    jo_begin_array(out);
    for (int i = 0; i < s->offer_count; ++i) {
        Offer *offer = s->offers[i];
        jo_begin_object(out);
        jo_kint(out, L"id", offer->id);
        jo_kstring(out, L"name", offer->name);
        jo_ku64(out, L"size", offer->size);
        /* drop the long-path prefix, except on network paths where it is part of a valid spelling */
        int prefixed = !wcsncmp(offer->path, L"\\\\?\\", 4) && wcsncmp(offer->path + 4, L"UNC\\", 4);
        if (with_path) jo_kstring(out, L"path", offer->path + (prefixed ? 4 : 0));
        jo_end_object(out);
    }
    jo_end_array(out);
}

static void write_messages(Share *s, JsonOut *out) {
    jo_key(out, L"messages");
    jo_begin_array(out);
    for (int i = 0; i < s->message_count; ++i) {
        Message *message = &s->messages[i];
        jo_begin_object(out);
        jo_kint(out, L"id", message->id);
        jo_kstring(out, L"from", message->from_phone ? L"phone" : L"pc");
        jo_kstring(out, L"text", message->text);
        jo_ku64(out, L"time", message->time);
        jo_end_object(out);
    }
    jo_end_array(out);
}

static void route_state(Share *s, Conn *conn) {
    JsonOut out;
    jo_init(&out);
    jo_begin_object(&out);
    enter(s);
    const wchar_t *state = state_of(s, conn->device);
    jo_kstring(&out, L"state", state);
    jo_kstring(&out, L"pc", s->pc);
    jo_kstring(&out, L"theme", s->theme);
    if (!wcscmp(state, L"allowed")) {
        write_offers(s, &out, 0);
        write_messages(s, &out);
        write_fetches(s, conn->device, &out);
    } else {
        jo_key(&out, L"offers"); jo_begin_array(&out); jo_end_array(&out);
        jo_key(&out, L"messages"); jo_begin_array(&out); jo_end_array(&out);
    }
    leave(s);
    jo_end_object(&out);
    send_json(conn, 200, &out);
}

/* Takes ownership of `text`. Returns the new id. Call with `lock` held. */
static int add_message(Share *s, wchar_t *text, int from_phone) {
    if (s->message_count == MAX_MESSAGES) {
        free(s->messages[0].text);
        memmove(s->messages, s->messages + 1, (MAX_MESSAGES - 1) * sizeof(Message));
        --s->message_count;
    }
    Message *message = &s->messages[s->message_count++];
    message->id = ++s->next_message;
    message->from_phone = from_phone;
    message->text = text;
    message->time = now_ms();
    return message->id;
}

static int text_bytes(const wchar_t *text) {
    int count = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
    return count ? count - 1 : 0;
}

static void route_message(Share *s, Conn *conn) {
    JsonValue *body = read_json(conn, MAX_MESSAGE_JSON);
    if (!body) return;
    const wchar_t *text = json_text(body, L"text", L"");
    int bytes = text_bytes(text);
    wchar_t *copy = bytes >= 1 && bytes <= (int)MAX_JSON ? _wcsdup(text) : NULL;
    if (!copy) { json_free(body); http_error(conn, 400, "A message needs 1 to 65536 bytes of text."); return; }
    JsonOut event;
    begin_event(&event, L"message");
    jo_kstring(&event, L"from", L"phone");
    jo_kstring(&event, L"text", text);
    jo_end_object(&event);
    json_free(body);
    enter(s);
    int id = is_allowed(s, conn->device) ? add_message(s, copy, 1) : 0;
    leave(s);
    if (!id) { free(copy); jo_release(&event); http_error(conn, 403, "This phone is not allowed."); return; }
    emit(s, &event);
    JsonOut out;
    jo_init(&out);
    jo_begin_object(&out);
    jo_kint(&out, L"id", id);
    jo_end_object(&out);
    send_json(conn, 200, &out);
}

/* ---------------------------------------------------------------- uploads */

static Upload *upload_find(Share *s, int id, const char *device) {
    for (int i = 0; i < s->upload_count; ++i) {
        Upload *upload = s->uploads[i];
        if (upload->id == id && !strcmp(upload->device, device)) return upload;
    }
    return NULL;
}

static void upload_free(Upload *upload) {
    if (!upload) return;
    free(upload->raw);
    free(upload->partial);
    free(upload);
}

/* Makes room for one more upload. Call with `lock` held. */
static int upload_room(Share *s) {
    int unfinished = 0;
    for (int i = 0; i < s->upload_count; ++i) unfinished += !s->uploads[i]->done;
    if (unfinished >= MAX_UNFINISHED) return 0;
    if (s->upload_count < s->upload_room) return 1;
    int room = s->upload_room ? s->upload_room * 2 : 64;
    Upload **grown = realloc(s->uploads, (size_t)room * sizeof(*grown));
    if (!grown) return 0;
    s->uploads = grown;
    s->upload_room = room;
    return 1;
}

/* Only for an upload nobody is writing. Call with `lock` held. */
static void upload_remove(Share *s, Upload *upload) {
    for (int i = 0; i < s->upload_count; ++i) {
        if (s->uploads[i] != upload) continue;
        s->uploads[i] = s->uploads[--s->upload_count];
        break;
    }
    upload_free(upload);
}

/* Makes the current writer (a stalled earlier request, usually) let go, then returns the upload with `lock` held.
   Returns NULL, still with `lock` held, when it vanished or would not let go. */
static Upload *upload_acquire(Share *s, int id, const char *device) {
    for (int tries = 0; tries < 400; ++tries) {
        Upload *upload = upload_find(s, id, device);
        if (!upload || !upload->busy) return upload;
        if (!tries) ++upload->generation;
        leave(s);
        Sleep(10);
        enter(s);
    }
    return NULL;
}

static int fits(Share *s, uint64_t needed) {
    ULARGE_INTEGER available;
    if (!GetDiskFreeSpaceExW(s->save_dir, &available, NULL, NULL)) return 0;
    return available.QuadPart >= FREE_MARGIN && needed <= available.QuadPart - FREE_MARGIN;
}

/* Marks the file as coming from outside, as browsers do, so Windows warns before running a received program.
   Drives without alternate streams (FAT) simply go without. */
static void mark_received(const wchar_t *folder, const wchar_t *name) {
    size_t length = wcslen(folder) + wcslen(name) + 20;
    wchar_t *stream = malloc(length * sizeof(wchar_t));
    if (!stream) return;
    swprintf(stream, length, L"%ls\\%ls:Zone.Identifier", folder, name);
    HANDLE file = CreateFileW(stream, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file != INVALID_HANDLE_VALUE) {
        static const char zone[] = "[ZoneTransfer]\r\nZoneId=3\r\n";
        DWORD written;
        WriteFile(file, zone, sizeof(zone) - 1, &written, NULL);
        CloseHandle(file);
    }
    free(stream);
}

/* Moves a complete partial file into place. The caller owns the upload (busy). */
static int upload_finish(Share *s, Upload *upload) {
    wchar_t saved[NAME_LIMIT + 1];
    if (!make_folders(s->save_dir) || !name_place(upload->partial, s->save_dir, upload->name, saved)) return 0;
    mark_received(s->save_dir, saved);
    enter(s);
    wcscpy(upload->saved, saved);
    upload->done = 1;
    leave(s);
    return 1;
}

static void reply_upload(Conn *conn, int id, uint64_t offset, const wchar_t *saved) {
    JsonOut out;
    jo_init(&out);
    jo_begin_object(&out);
    if (id) jo_kint(&out, L"id", id);
    jo_ku64(&out, L"offset", offset);
    if (saved) { jo_kbool(&out, L"done", 1); jo_kstring(&out, L"savedAs", saved); }
    jo_end_object(&out);
    send_json(conn, 200, &out);
}

static void reply_conflict(Conn *conn, const char *sentence, uint64_t offset) {
    char body[192];
    int length = snprintf(body, sizeof(body), "{\"error\":\"%s\",\"offset\":%llu}", sentence, (unsigned long long)offset);
    http_reply(conn, 409, JSON_TYPE, body, (size_t)length);
}

static uint64_t file_length(const wchar_t *path) {
    WIN32_FILE_ATTRIBUTE_DATA data;
    if (!GetFileAttributesExW(path, GetFileExInfoStandard, &data)) return UINT64_MAX;
    return ((uint64_t)data.nFileSizeHigh << 32) | data.nFileSizeLow;
}

static int create_empty(const wchar_t *path) {
    HANDLE file = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return 0;
    CloseHandle(file);
    return 1;
}

static void route_upload_begin(Share *s, Conn *conn) {
    JsonValue *body = read_json(conn, MAX_JSON);
    if (!body) return;
    const wchar_t *raw = json_text(body, L"name", NULL);
    const JsonValue *number = json_member(body, L"size");
    double size_given = number && number->type == JSON_NUMBER ? number->number : -1;
    if (!raw || !(size_given >= 0 && size_given <= MAX_SIZE) || size_given != (double)(uint64_t)size_given) {
        json_free(body);
        http_error(conn, 400, "An upload needs a name and a whole size.");
        return;
    }
    const JsonValue *stamp_given = json_member(body, L"stamp");
    if (stamp_given && stamp_given->type == JSON_NULL) stamp_given = NULL;
    if (stamp_given && !(stamp_given->type == JSON_NUMBER && stamp_given->number >= -MAX_SIZE
                         && stamp_given->number <= MAX_SIZE && stamp_given->number == (double)(int64_t)stamp_given->number)) {
        json_free(body);
        http_error(conn, 400, "The stamp must be a whole number.");
        return;
    }
    int has_stamp = stamp_given != NULL;
    int64_t stamp = has_stamp ? (int64_t)stamp_given->number : 0;
    uint64_t size = (uint64_t)size_given;
    int status = 0;
    const char *problem = NULL;
    Progress progress;
    int id = 0;
    uint64_t offset = 0;

    enter(s);
    Upload *upload = NULL;
    for (int i = 0; i < s->upload_count; ++i) {
        Upload *other = s->uploads[i];
        if (!other->done && other->size == size && other->has_stamp == has_stamp && other->stamp == stamp
            && !strcmp(other->device, conn->device) && !wcscmp(other->raw, raw)) { id = other->id; break; }
    }
    if (id) upload = upload_acquire(s, id, conn->device);
    if (!is_allowed(s, conn->device)) status = 403, problem = "This phone is not allowed.";
    else if (id && !upload) status = 409, problem = "That upload is still busy.";
    else if (upload) {
        uint64_t on_disk = file_length(upload->partial);
        if (on_disk != upload->have) {
            if (on_disk == UINT64_MAX || on_disk > upload->size) {
                if (!make_folders(s->partial_dir) || !create_empty(upload->partial)) status = 500, problem = "The file could not be created.";
                on_disk = 0;
            }
            upload->have = on_disk;
        }
        if (!status && !fits(s, size - upload->have)) status = 507, problem = "The computer does not have enough free space.";
    } else {
        if (!fits(s, size)) status = 507, problem = "The computer does not have enough free space.";
        else if (!upload_room(s)) status = 503, problem = "Too many unfinished uploads.";
        else {
            char token[33];
            size_t length = wcslen(s->partial_dir) + 48;
            upload = calloc(1, sizeof(*upload));
            if (upload) {
                upload->raw = _wcsdup(raw);
                upload->partial = malloc(length * sizeof(wchar_t));
            }
            if (!upload || !upload->raw || !upload->partial || !random_hex(token)) status = 500, problem = "The computer ran out of memory.";
            else {
                swprintf(upload->partial, length, L"%ls\\%hs.part", s->partial_dir, token);
                name_clean(raw, upload->name);
                memcpy(upload->device, conn->device, 33);
                upload->size = size;
                upload->stamp = stamp;
                upload->has_stamp = has_stamp;
                if (!make_folders(s->partial_dir) || !create_empty(upload->partial)) status = 500, problem = "The file could not be created.";
            }
            if (status) { upload_free(upload); upload = NULL; }
            else { upload->id = ++s->next_upload; s->uploads[s->upload_count++] = upload; }
        }
    }
    if (!status) {
        id = upload->id;
        offset = upload->have;
        upload->reported = GetTickCount64();
        progress_of(upload, &progress);
    }
    leave(s);
    json_free(body);
    if (status) { http_error(conn, status, problem); return; }

    emit_upload(s, &progress, L"active");
    reply_upload(conn, id, offset, NULL);
}

typedef struct { Share *s; Upload *upload; unsigned generation, epoch; } Writer;

static int writer_aborted(Conn *conn) {
    Writer *writer = conn->owner;
    enter(writer->s);
    int gone = writer->upload->generation != writer->generation || writer->s->epoch != writer->epoch;
    leave(writer->s);
    return gone;
}

static void route_upload_put(Share *s, Conn *conn, int id) {
    uint64_t offset = 0;
    size_t digits = strlen(conn->query) > 7 ? strspn(conn->query + 7, "0123456789") : 0;
    if (strncmp(conn->query, "offset=", 7) || !digits || digits > 16 || conn->query[7 + digits]) {
        http_error(conn, 400, "The offset is missing.");
        return;
    }
    for (size_t i = 0; i < digits; ++i) offset = offset * 10 + (uint64_t)(conn->query[7 + i] - '0');
    if (conn->length > MAX_CHUNK) { http_error(conn, 413, "A piece may be at most 4 MiB."); return; }

    enter(s);
    Upload *upload = upload_acquire(s, id, conn->device);
    if (!upload) {
        int exists = upload_find(s, id, conn->device) != NULL;
        leave(s);
        http_error(conn, exists ? 409 : 404, exists ? "That upload is still busy." : "There is no such upload.");
        return;
    }
    if (upload->done) {
        /* the answer to the last piece may have been lost: say again how it ended */
        JsonOut out;
        jo_init(&out);
        jo_begin_object(&out);
        jo_kstring(&out, L"error", L"That file is already complete.");
        jo_ku64(&out, L"offset", upload->size);
        jo_kbool(&out, L"done", 1);
        jo_kstring(&out, L"savedAs", upload->saved);
        jo_end_object(&out);
        leave(s);
        send_json(conn, 409, &out);
        return;
    }
    if (offset != upload->have) {
        uint64_t have = upload->have;
        leave(s);
        reply_conflict(conn, "The upload continues from a different place.", have);
        return;
    }
    if (conn->length > upload->size - upload->have) {
        leave(s);
        http_error(conn, 400, "That is more than the file size.");
        return;
    }
    upload->busy = 1;
    Writer writer = { s, upload, upload->generation, 0 };
    int counted;
    writer.epoch = transfer_begin(s, conn->device, &counted);
    leave(s);

    int status = 0, dropped = 0;
    const char *problem = NULL;
    Progress progress;
    HANDLE file = CreateFileW(upload->partial, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                              FILE_ATTRIBUTE_NORMAL, NULL);
    char *block = malloc(BLOCK);
    LARGE_INTEGER at = { .QuadPart = (LONGLONG)offset }, actual = { 0 };
    if (file == INVALID_HANDLE_VALUE || !block || !GetFileSizeEx(file, &actual) || (uint64_t)actual.QuadPart < offset
        || !SetFilePointerEx(file, at, NULL, FILE_BEGIN) || !SetEndOfFile(file)) {
        status = 500, problem = "The file could not be written.";
        enter(s);
        upload->have = 0;                  /* the partial file changed under us: start over */
        leave(s);
        create_empty(upload->partial);
    }
    conn->owner = &writer;
    conn->aborted = writer_aborted;
    if (!status && !send_continue(conn)) dropped = 1;
    ULONGLONG deadline = GetTickCount64() + CHUNK_LIMIT_MS;
    while (!status && !dropped) {
        int got = http_read_body(conn, block, BLOCK, deadline);
        if (got <= 0) { dropped = got < 0; break; }
        DWORD wrote = 0;
        if (!WriteFile(file, block, (DWORD)got, &wrote, NULL) || wrote != (DWORD)got) {
            status = 507, problem = "The computer could not store the file.";
            break;
        }
        int report = 0;
        enter(s);
        upload->have += (uint64_t)got;
        ULONGLONG now = GetTickCount64();
        if (upload->have < upload->size && now - upload->reported >= PROGRESS_MS) {
            upload->reported = now;
            progress_of(upload, &progress);
            report = 1;
        }
        leave(s);
        if (report) emit_upload(s, &progress, L"active");
    }
    int withdrawn = writer_aborted(conn);
    conn->aborted = NULL;
    free(block);
    if (file != INVALID_HANDLE_VALUE) CloseHandle(file);

    enter(s);
    int complete = !status && !dropped && !withdrawn && upload->have == upload->size;
    leave(s);
    if (complete && !upload_finish(s, upload)) status = 500, problem = "The file could not be saved.", complete = 0;

    const wchar_t *state = NULL;
    uint64_t have;
    wchar_t saved[NAME_LIMIT + 1];
    enter(s);
    upload->busy = 0;
    transfer_end(s, conn->device, counted, writer.epoch);
    have = upload->have;
    wcscpy(saved, upload->saved);
    progress_of(upload, &progress);
    if (complete) state = L"done";
    else if (s->epoch != writer.epoch) state = L"cancelled";
    else if (upload->generation == writer.generation && (dropped || status)) state = L"error";
    leave(s);
    if (state) emit_upload(s, &progress, state);

    if (status) http_error(conn, status, problem);
    else if (withdrawn) reply_conflict(conn, "That upload was taken over.", have);
    else if (!dropped) reply_upload(conn, 0, have, complete ? saved : NULL);
}

static void route_upload_cancel(Share *s, Conn *conn, int id) {
    JsonValue *body = read_json(conn, MAX_JSON);
    if (!body) return;
    json_free(body);
    Progress progress;
    int cancelled = 0;
    enter(s);
    Upload *upload = upload_acquire(s, id, conn->device);
    if (!upload) {
        int exists = upload_find(s, id, conn->device) != NULL;
        leave(s);
        http_error(conn, exists ? 409 : 404, exists ? "That upload is still busy." : "There is no such upload.");
        return;
    }
    if (!upload->done) {
        cancelled = 1;
        DeleteFileW(upload->partial);      /* the writer, if there was one, has closed it */
        progress_of(upload, &progress);
        upload_remove(s, upload);
    }
    leave(s);
    if (cancelled) emit_upload(s, &progress, L"cancelled");
    http_reply(conn, 200, JSON_TYPE, "{}", 2);
}

/* ---------------------------------------------------------------- downloads */

static Offer *offer_find(Share *s, int id) {
    for (int i = 0; i < s->offer_count; ++i) if (s->offers[i]->id == id) return s->offers[i];
    return NULL;
}

static void route_ticket(Share *s, Conn *conn, int offer) {
    if (conn->length > MAX_JSON) { http_error(conn, 413, "That request is too large."); return; }
    char ignored[1024];
    int got;
    ULONGLONG deadline = GetTickCount64() + SHARE_IDLE_MS;
    while ((got = http_read_body(conn, ignored, sizeof(ignored), deadline)) > 0) { }
    if (got < 0) return;
    char token[33];
    if (!random_hex(token)) { http_error(conn, 500, "No ticket could be made."); return; }
    enter(s);
    int status = !is_allowed(s, conn->device) ? 403 : !offer_find(s, offer) ? 404 : 200;
    if (status == 200) {
        Ticket *ticket = &s->tickets[0];
        for (int i = 0; i < MAX_TICKETS; ++i) {
            if (!s->tickets[i].token[0]) { ticket = &s->tickets[i]; break; }
            if (s->tickets[i].made < ticket->made) ticket = &s->tickets[i];
        }
        memcpy(ticket->token, token, 33);
        memcpy(ticket->device, conn->device, 33);
        ticket->offer = offer;
        ticket->made = GetTickCount64();
        ticket->reported = 0;
    }
    leave(s);
    if (status != 200) {
        http_error(conn, status, status == 403 ? "This phone is not allowed." : "That file is no longer offered.");
        return;
    }
    char body[64];
    int length = snprintf(body, sizeof(body), "{\"url\":\"/d/%s\"}", token);
    http_reply(conn, 200, JSON_TYPE, body, (size_t)length);
}

typedef struct { Share *s; int offer; unsigned epoch; } Reader;

static int reader_aborted(Conn *conn) {
    Reader *reader = conn->owner;
    enter(reader->s);
    int gone = reader->s->epoch != reader->epoch || !offer_find(reader->s, reader->offer);
    leave(reader->s);
    return gone;
}

static int number_at(const char **cursor, uint64_t *value) {
    const char *c = *cursor;
    uint64_t result = 0;
    int digits = 0;
    for (; *c >= '0' && *c <= '9'; ++c, ++digits) {
        if (result > (uint64_t)MAX_SIZE) result = (uint64_t)MAX_SIZE;   /* saturate: far past any file */
        else result = result * 10 + (uint64_t)(*c - '0');
    }
    *cursor = c;
    *value = result;
    return digits > 0;
}

/* 200 = send everything (no range, or one we do not understand), 206 = [first,last], 416 = outside the file. */
static int parse_range(const char *range, uint64_t size, uint64_t *first, uint64_t *last) {
    *first = 0;
    *last = size ? size - 1 : 0;
    if (!range || strncmp(range, "bytes=", 6)) return 200;
    const char *c = range + 6;
    uint64_t a = 0, b = 0;
    int has_a = number_at(&c, &a);
    if (*c++ != '-') return 200;
    int has_b = number_at(&c, &b);
    if (*c || (!has_a && !has_b)) return 200;
    if (!has_a) {
        if (!b || !size) return 416;
        *first = b >= size ? 0 : size - b;
        return 206;
    }
    if (has_b && b < a) return 200;
    if (a >= size) return 416;
    *first = a;
    if (has_b && b < *last) *last = b;
    return 206;
}

/* attachment; an ASCII stand-in plus the exact name, percent encoded (RFC 5987). */
static void disposition(const wchar_t *name, char *out, size_t count) {
    char plain[NAME_LIMIT + 1], exact[NAME_LIMIT * 9 + 1];
    size_t used = 0;
    for (const wchar_t *c = name; *c && used < NAME_LIMIT; ++c) plain[used++] = *c >= 0x20 && *c < 0x7f && *c != L'"' && *c != L'\\' ? (char)*c : '_';
    plain[used] = 0;
    char *utf8 = narrow(name);
    used = 0;
    for (const unsigned char *c = (const unsigned char *)(utf8 ? utf8 : "file"); *c && used + 3 < sizeof(exact); ++c) {
        if ((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || strchr("-._~", *c)) exact[used++] = (char)*c;
        else used += (size_t)snprintf(exact + used, 4, "%%%02X", *c);
    }
    exact[used] = 0;
    free(utf8);
    snprintf(out, count, "Content-Disposition: attachment; filename=\"%s\"; filename*=UTF-8''%s\r\n", plain, exact);
}

static void route_download(Share *s, Conn *conn, const char *token) {
    int offer_id = 0;
    char device[33] = "";
    wchar_t *path = NULL, name[NAME_LIMIT + 1];
    enter(s);
    for (int i = 0; i < MAX_TICKETS && is_hex32(token); ++i) {
        Ticket *ticket = &s->tickets[i];
        if (!ticket->token[0] || !same_secret(token, ticket->token)) continue;
        if (GetTickCount64() - ticket->made > SHARE_TICKET_MS) { ticket->token[0] = 0; break; }
        Offer *offer = offer_find(s, ticket->offer);
        if (!offer) break;
        offer_id = offer->id;
        memcpy(device, ticket->device, 33);
        path = _wcsdup(offer->path);
        name_clean(offer->name, name);
        break;
    }
    leave(s);
    if (!path) { http_error(conn, 404, "This download link is no longer valid."); return; }

    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                              FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    free(path);
    LARGE_INTEGER length;
    char *block = malloc(BLOCK);
    if (file == INVALID_HANDLE_VALUE || !block || !GetFileSizeEx(file, &length)) {
        if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
        free(block);
        http_error(conn, 404, "The file cannot be read on the computer.");
        return;
    }
    uint64_t size = (uint64_t)length.QuadPart, first, last;
    int status = parse_range(conn->range, size, &first, &last);
    char extra[2400];
    if (status == 416) {
        CloseHandle(file);
        free(block);
        snprintf(extra, sizeof(extra), "Content-Range: bytes */%llu\r\nAccept-Ranges: bytes\r\n", (unsigned long long)size);
        http_send_head(conn, 416, JSON_TYPE, 0, extra);
        return;
    }
    uint64_t left = size ? last - first + 1 : 0, position = first;
    char attachment[2200];
    disposition(name, attachment, sizeof(attachment));
    int used = snprintf(extra, sizeof(extra), "Accept-Ranges: bytes\r\n%s", attachment);
    if (status == 206) snprintf(extra + used, sizeof(extra) - (size_t)used, "Content-Range: bytes %llu-%llu/%llu\r\n",
                                (unsigned long long)first, (unsigned long long)last, (unsigned long long)size);

    Reader reader = { s, offer_id, 0 };
    int counted;
    enter(s);
    reader.epoch = transfer_begin(s, device, &counted);
    fetch_note(s, device, offer_id, position, size, L"active");
    leave(s);
    conn->owner = &reader;
    conn->aborted = reader_aborted;

    LARGE_INTEGER at = { .QuadPart = (LONGLONG)first };
    int ok = SetFilePointerEx(file, at, NULL, FILE_BEGIN) && http_send_head(conn, status, "application/octet-stream", left, extra);
    while (ok && left) {
        DWORD want = left > BLOCK ? BLOCK : (DWORD)left, got = 0;
        if (!ReadFile(file, block, want, &got, NULL) || !got || !http_send(conn, block, got)) { ok = 0; break; }
        left -= got;
        position += got;
        int report = 0;
        enter(s);
        if (position < size) fetch_note(s, device, offer_id, position, size, L"active");
        for (int i = 0; i < MAX_TICKETS && position < size; ++i) {
            Ticket *ticket = &s->tickets[i];
            ULONGLONG now = GetTickCount64();
            if (ticket->token[0] && !strcmp(ticket->token, token) && now - ticket->reported >= PROGRESS_MS) {
                ticket->reported = now;
                report = 1;
            }
        }
        leave(s);
        if (report) emit_download(s, offer_id, position, size, L"active");
    }
    int withdrawn = reader_aborted(conn);
    conn->aborted = NULL;
    CloseHandle(file);
    free(block);
    const wchar_t *outcome = ok ? (position == size ? L"done" : L"active") : withdrawn ? L"cancelled" : L"error";
    enter(s);
    transfer_end(s, device, counted, reader.epoch);
    fetch_note(s, device, offer_id, position, size, outcome);
    leave(s);
    emit_download(s, offer_id, position, size, outcome);
}

/* ---------------------------------------------------------------- routing */

static void route_static(Share *s, Conn *conn, const wchar_t *file_name, const char *type) {
    size_t count = wcslen(s->web_dir) + 32;
    wchar_t *path = malloc(count * sizeof(wchar_t));
    if (path) swprintf(path, count, L"%ls\\%ls", s->web_dir, file_name);
    HANDLE file = path ? CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL)
                       : INVALID_HANDLE_VALUE;
    free(path);
    LARGE_INTEGER size = { 0 };
    char *data = NULL;
    DWORD got = 0;
    if (file != INVALID_HANDLE_VALUE && GetFileSizeEx(file, &size) && size.QuadPart <= 4 * 1024 * 1024) {
        data = malloc((size_t)size.QuadPart + 1);
        if (data && (!ReadFile(file, data, (DWORD)size.QuadPart, &got, NULL) || got != (DWORD)size.QuadPart)) { free(data); data = NULL; }
    }
    if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    if (data) http_reply(conn, 200, type, data, got);
    else http_error(conn, 404, "That page is missing.");
    free(data);
}

/* Matches "<prefix><id><suffix>" and returns the id, or 0. */
static int path_id(const char *path, const char *prefix, const char *suffix) {
    size_t length = strlen(prefix);
    if (strncmp(path, prefix, length)) return 0;
    path += length;
    size_t digits = strspn(path, "0123456789");
    if (!digits || digits > 9 || strcmp(path + digits, suffix)) return 0;
    return atoi(path);
}

static void route(Share *s, Conn *conn) {
    if (locked_out(s, conn->address)) { http_error(conn, 429, "Too many wrong codes. Try again in 10 minutes."); return; }
    char bare[32];
    snprintf(bare, sizeof(bare), "%s", s->port == 80 ? s->ip : s->host);
    if (!conn->host || (strcmp(conn->host, s->host) && strcmp(conn->host, bare))) { http_error(conn, 403, "Wrong address."); return; }
    if (conn->origin && strcmp(conn->origin, s->origin)) { http_error(conn, 403, "Requests from other sites are refused."); return; }
    if (conn->has_transfer_encoding) { http_error(conn, 501, "Transfer encodings are not supported."); return; }

    int get = !strcmp(conn->method, "GET"), post_method = !strcmp(conn->method, "POST"), put = !strcmp(conn->method, "PUT");
    if (!get && !post_method && !put) { http_error(conn, 405, "That method is not supported."); return; }
    if ((post_method || put) && !conn->has_length) { http_error(conn, 411, "The length of the body is required."); return; }
    if (get && conn->length) { http_error(conn, 400, "A GET request has no body."); return; }
    const char *path = conn->target;

    if (get && !strcmp(path, "/")) { route_static(s, conn, L"index.html", "text/html; charset=utf-8"); return; }
    if (get && !strcmp(path, "/app.js")) { route_static(s, conn, L"app.js", "text/javascript; charset=utf-8"); return; }
    if (get && !strcmp(path, "/style.css")) { route_static(s, conn, L"style.css", "text/css; charset=utf-8"); return; }
    if (get && !strncmp(path, "/d/", 3)) { route_download(s, conn, path + 3); return; }
    if (strncmp(path, "/api/", 5)) { http_error(conn, 404, "There is nothing here."); return; }

    if (!conn->key || !same_secret(conn->key, s->key)) {
        if (conn->key) wrong_key(s, conn->address);
        http_error(conn, 401, "Scan the code again.");
        return;
    }
    if (!is_hex32(conn->device)) { http_error(conn, 400, "The device id is missing."); return; }

    int upload_put = put ? path_id(path, "/api/upload/", "") : 0;
    int upload_cancel = post_method ? path_id(path, "/api/upload/", "/cancel") : 0;
    int ticket = post_method ? path_id(path, "/api/ticket/", "") : 0;
    int hello = post_method && !strcmp(path, "/api/hello"), state = get && !strcmp(path, "/api/state");

    int allowed;
    enter(s);
    Peer *peer = peer_find(s, conn->address);
    if (peer) peer->wrong = 0;
    Known *known = known_find(s, conn->device);
    if (known) {
        known->seen = GetTickCount64();
        if (!strcmp(s->current, conn->device)) s->current_seen = GetTickCount64();
    }
    allowed = is_allowed(s, conn->device);
    leave(s);

    if (hello) route_hello(s, conn);
    else if (state) route_state(s, conn);
    else if (!allowed) http_error(conn, 403, "This phone is not allowed.");
    else if (post_method && !strcmp(path, "/api/message")) route_message(s, conn);
    else if (post_method && !strcmp(path, "/api/upload")) route_upload_begin(s, conn);
    else if (upload_put) route_upload_put(s, conn, upload_put);
    else if (upload_cancel) route_upload_cancel(s, conn, upload_cancel);
    else if (ticket) route_ticket(s, conn, ticket);
    else http_error(conn, 404, "There is nothing here.");
}

/* ---------------------------------------------------------------- threads */

typedef struct { Share *s; int refuse; Conn conn; } Job;

static unsigned __stdcall serve(void *argument) {
    Job *job = argument;
    int status = http_read_request(&job->conn);
    if (job->refuse && status >= 0) http_error(&job->conn, 503, "The PC is busy.");
    else if (!status) route(job->s, &job->conn);
    else if (status == 431) http_error(&job->conn, 431, "The request headers are too large.");
    else if (status > 0) http_error(&job->conn, status, "The request could not be understood.");
    if (status < 0) closesocket(job->conn.socket);          /* nothing was asked, nothing to deliver */
    else http_finish(&job->conn);
    free(job);
    return 0;
}

static void start_connection(Share *s, SOCKET socket, uint32_t address) {
    u_long nonblocking = 1;
    ioctlsocket(socket, FIONBIO, &nonblocking);
    BOOL at_once = TRUE;                 /* an answer is a head and a body: do not hold the second back */
    setsockopt(socket, IPPROTO_TCP, TCP_NODELAY, (const char *)&at_once, sizeof(at_once));
    int slot = -1, running = 0, same = 0;
    for (int i = 0; i < MAX_SLOTS; ++i) {
        HANDLE thread = s->slots[i].thread;
        if (thread && WaitForSingleObject(thread, 0) == WAIT_OBJECT_0) {
            CloseHandle(thread);
            s->slots[i].thread = thread = NULL;
        }
        if (thread) { ++running; if (s->slots[i].address == address) ++same; }
        else if (slot < 0) slot = i;
    }
    /* Dropped without an answer: a refusal thread would let a silent device hold the spare slots too. */
    if (same >= MAX_PER_ADDRESS) { closesocket(socket); return; }
    Job *job = slot >= 0 ? calloc(1, sizeof(*job)) : NULL;
    if (job) {
        job->s = s;
        job->refuse = running >= MAX_CONNECTIONS;
        job->conn.socket = socket;
        job->conn.stopping = &s->stopping;
        job->conn.address = address;
        s->slots[slot].address = address;
        s->slots[slot].thread = (HANDLE)_beginthreadex(NULL, 0, serve, job, 0, NULL);
        if (s->slots[slot].thread) return;
        free(job);
    }
    closesocket(socket);
}

static unsigned __stdcall accept_loop(void *argument) {
    Share *s = argument;
    while (!InterlockedCompareExchange(&s->stopping, 0, 0)) {
        fd_set set;
        FD_ZERO(&set);
        FD_SET(s->listener, &set);
        struct timeval slice = { 0, 100000 };
        if (select(0, &set, NULL, NULL, &slice) > 0) {
            struct sockaddr_in peer = { 0 };
            int length = sizeof(peer);
            SOCKET socket = accept(s->listener, (struct sockaddr *)&peer, &length);
            if (socket != INVALID_SOCKET) start_connection(s, socket, peer.sin_addr.s_addr);
        }
        expire_phone(s);
    }
    return 0;
}

/* ---------------------------------------------------------------- public interface */

static void release(Share *s) {
    if (s->listener != INVALID_SOCKET) closesocket(s->listener);
    for (int i = 0; i < s->upload_count; ++i) upload_free(s->uploads[i]);
    free(s->uploads);
    for (int i = 0; i < s->offer_count; ++i) {
        free(s->offers[i]->path);
        free(s->offers[i]->name);
        free(s->offers[i]);
    }
    clear_messages(s);
    free(s->save_dir);
    free(s->partial_dir);
    free(s->web_dir);
    free(s->shown_dir);
    DeleteCriticalSection(&s->lock);
    DeleteCriticalSection(&s->event_lock);
    free(s);
    WSACleanup();
}

static Share *fail(Share *s, wchar_t *error, size_t count, const wchar_t *sentence) {
    if (error && count) swprintf(error, count, L"%ls", sentence);
    if (s) release(s);
    return NULL;
}

Share *share_start(const ShareConfig *config, wchar_t *error, size_t error_count) {
    if (error && error_count) *error = 0;
    if (!config || !config->save_dir || !config->web_dir || !config->bind_ip)
        return fail(NULL, error, error_count, L"The settings are incomplete.");
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data)) return fail(NULL, error, error_count, L"Windows networking could not start.");
    Share *s = calloc(1, sizeof(*s));
    if (!s) { WSACleanup(); return fail(NULL, error, error_count, L"Out of memory."); }
    InitializeCriticalSection(&s->lock);
    InitializeCriticalSection(&s->event_lock);
    s->listener = INVALID_SOCKET;
    s->on_event = config->on_event;
    s->context = config->context;

    struct sockaddr_in address = { .sin_family = AF_INET, .sin_port = htons(config->port) };
    /* "0.0.0.0" is refused: the Host check needs the one address the phone will use. */
    if (inet_pton(AF_INET, config->bind_ip, &address.sin_addr) != 1 || !address.sin_addr.s_addr)
        return fail(s, error, error_count, L"The network address is not valid.");
    inet_ntop(AF_INET, &address.sin_addr, s->ip, sizeof(s->ip));

    s->save_dir = long_path(config->save_dir);
    s->web_dir = long_path(config->web_dir);
    if (!s->save_dir || !s->web_dir || !make_folders(s->save_dir))
        return fail(s, error, error_count, L"The folder for received files cannot be created.");
    size_t count = wcslen(s->save_dir) + 16;
    s->partial_dir = malloc(count * sizeof(wchar_t));
    s->shown_dir = _wcsdup(s->save_dir + (wcsncmp(s->save_dir, L"\\\\?\\UNC\\", 8) ? 4 : 0));
    if (!s->partial_dir || !s->shown_dir) return fail(s, error, error_count, L"Out of memory.");
    swprintf(s->partial_dir, count, L"%ls\\.partial", s->save_dir);

    DWORD pc_count = 64;
    if (!GetComputerNameW(s->pc, &pc_count)) wcscpy(s->pc, L"PC");
    s->theme = L"midnight";
    if (!random_hex(s->key)) return fail(s, error, error_count, L"No random key could be made.");

    s->listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    BOOL yes = TRUE;
    int length = sizeof(address);
    if (s->listener == INVALID_SOCKET
        || setsockopt(s->listener, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&yes, sizeof(yes))
        || bind(s->listener, (struct sockaddr *)&address, sizeof(address))
        || listen(s->listener, 32)
        || getsockname(s->listener, (struct sockaddr *)&address, &length))
        return fail(s, error, error_count, L"The port could not be opened.");
    s->port = ntohs(address.sin_port);
    snprintf(s->host, sizeof(s->host), "%s:%u", s->ip, (unsigned)s->port);
    snprintf(s->origin, sizeof(s->origin), "http://%s", s->port == 80 ? s->ip : s->host);

    s->acceptor = (HANDLE)_beginthreadex(NULL, 0, accept_loop, s, 0, NULL);
    if (!s->acceptor) return fail(s, error, error_count, L"The server thread could not start.");
    return s;
}

void share_stop(Share *s) {
    if (!s) return;
    InterlockedExchange(&s->stopping, 1);
    WaitForSingleObject(s->acceptor, INFINITE);
    CloseHandle(s->acceptor);
    for (int i = 0; i < MAX_SLOTS; ++i) {
        if (!s->slots[i].thread) continue;
        WaitForSingleObject(s->slots[i].thread, INFINITE);
        CloseHandle(s->slots[i].thread);
    }
    release(s);
}

void share_url(Share *s, char *out, size_t count) {
    if (out && count) snprintf(out, count, "http://%s/#k=%s", s->host, s->key);
}

int share_allow(Share *s, const char *device_id, int allow) {
    if (!s || !is_hex32(device_id)) return 0;
    Notice notice = { 0 };
    enter(s);
    Known *known = known_find(s, device_id);
    /* only the phone that is asking can be allowed; any phone seen this session can be refused */
    if (known && allow && strcmp(s->current, device_id)) known = NULL;
    if (known) {
        known->decision = allow ? ALLOWED : DENIED;
        set_notice(&notice, allow ? L"allowed" : L"denied", known);
        if (!strcmp(s->current, device_id)) {
            if (allow) became_allowed(s, device_id);
            else { drop_current(s); ++s->epoch; }
        }
        if (!allow) for (int i = 0; i < MAX_TICKETS; ++i) if (!strcmp(s->tickets[i].device, device_id)) s->tickets[i].token[0] = 0;
    }
    leave(s);
    post(s, &notice);
    return known != NULL;
}

int share_offer_file(Share *s, const wchar_t *path) {
    if (!s || !path) return 0;
    Offer *offer = calloc(1, sizeof(*offer));
    if (!offer) return 0;
    offer->path = long_path(path);
    WIN32_FILE_ATTRIBUTE_DATA data;
    int id = 0;
    if (offer->path && GetFileAttributesExW(offer->path, GetFileExInfoStandard, &data)
        && !(data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
        const wchar_t *slash = wcsrchr(offer->path, L'\\');
        offer->name = _wcsdup(slash ? slash + 1 : offer->path);
        offer->size = ((uint64_t)data.nFileSizeHigh << 32) | data.nFileSizeLow;
        enter(s);
        if (offer->name && s->offer_count < MAX_OFFERS) {
            id = offer->id = ++s->next_offer;
            s->offers[s->offer_count++] = offer;
        }
        leave(s);
    }
    if (!id) { free(offer->path); free(offer->name); free(offer); return 0; }
    emit_offers(s);
    return id;
}

int share_remove_offer(Share *s, int offer_id) {
    if (!s) return 0;
    Offer *removed = NULL;
    enter(s);
    for (int i = 0; i < s->offer_count; ++i) {
        if (s->offers[i]->id != offer_id) continue;
        removed = s->offers[i];
        memmove(s->offers + i, s->offers + i + 1, (size_t)(--s->offer_count - i) * sizeof(*s->offers));
        break;
    }
    if (removed) for (int i = 0; i < MAX_TICKETS; ++i) if (s->tickets[i].offer == offer_id) s->tickets[i].token[0] = 0;
    leave(s);
    if (!removed) return 0;
    free(removed->path);
    free(removed->name);
    free(removed);
    emit_offers(s);
    return 1;
}

int share_set_theme(Share *s, const char *name) {
    static const struct { const char *name; const wchar_t *wide; } themes[] = {
        { "midnight", L"midnight" }, { "caramella", L"caramella" }, { "grid", L"grid" }, { "ocean", L"ocean" } };
    for (size_t i = 0; s && name && i < sizeof(themes) / sizeof(*themes); ++i) {
        if (strcmp(name, themes[i].name)) continue;
        enter(s);
        s->theme = themes[i].wide;
        leave(s);
        return 1;
    }
    return 0;
}

int share_send_text(Share *s, const char *utf8) {
    if (!s || !utf8) return 0;
    size_t length = strlen(utf8);
    if (!length || length > MAX_JSON) return 0;
    wchar_t *text = widen(utf8, (int)length);
    if (!text) return 0;
    enter(s);
    int id = add_message(s, text, 0);
    leave(s);
    return id;
}

void share_disconnect(Share *s) {
    if (!s) return;
    Notice notice = { 0 };
    enter(s);
    if (s->current[0]) {
        notice.event = L"left";
        memcpy(notice.device, s->current, 33);
    }
    for (int i = 0; i < MAX_KNOWN; ++i) {
        Known *known = &s->known[i];
        if (known->id[0] && (known->decision == ALLOWED || !strcmp(known->id, s->current))) known->decision = UNDECIDED;
    }
    drop_current(s);
    ++s->epoch;
    s->last_allowed[0] = 0;
    for (int i = 0; i < MAX_TICKETS; ++i) s->tickets[i].token[0] = 0;
    clear_messages(s);
    leave(s);
    post(s, &notice);
}

char *share_snapshot(Share *s) {
    if (!s) return NULL;
    char url[96];
    share_url(s, url, sizeof(url));
    JsonOut out;
    jo_init(&out);
    jo_begin_object(&out);
    jo_key(&out, L"url");
    jo_string_utf8(&out, url);
    jo_kstring(&out, L"pc", s->pc);
    enter(s);
    jo_kstring(&out, L"theme", s->theme);
    jo_key(&out, L"device");
    Known *known = s->current[0] ? known_find(s, s->current) : NULL;
    if (known) {
        jo_begin_object(&out);
        jo_key(&out, L"id");
        jo_string_utf8(&out, known->id);
        jo_kstring(&out, L"name", known->name);
        jo_kstring(&out, L"state", known->decision == ALLOWED ? L"allowed" : L"pending");
        jo_end_object(&out);
    } else jo_null(&out);
    write_offers(s, &out, 1);
    write_messages(s, &out);
    jo_key(&out, L"uploads");
    jo_begin_array(&out);
    for (int i = 0; i < s->upload_count; ++i) {
        Upload *upload = s->uploads[i];
        jo_begin_object(&out);
        jo_kint(&out, L"id", upload->id);
        jo_kstring(&out, L"name", upload->name);
        jo_ku64(&out, L"size", upload->size);
        jo_ku64(&out, L"done", upload->have);
        jo_kstring(&out, L"state", upload->done ? L"done" : L"active");
        jo_kstring(&out, L"savedAs", upload->saved);
        jo_end_object(&out);
    }
    jo_end_array(&out);
    leave(s);
    jo_end_object(&out);
    return take_utf8(&out);
}

/* Adapters that exist only inside this computer, or tunnel elsewhere: the phone cannot reach them. */
static int virtual_adapter(const IP_ADAPTER_ADDRESSES *adapter) {
    static const wchar_t *marks[] = { L"virtual", L"hyper-v", L"vethernet", L"virtualbox", L"vmware", L"wsl",
                                      L"tap-", L"wintun", L"wireguard", L"vpn", L"tailscale", L"zerotier" };
    wchar_t text[600];
    swprintf(text, 600, L"%.290ls|%.290ls", adapter->Description ? adapter->Description : L"",
             adapter->FriendlyName ? adapter->FriendlyName : L"");
    _wcslwr(text);
    /* the Windows hotspot is a "Wi-Fi Direct Virtual Adapter", but it has no gateway and is skipped for that */
    for (size_t i = 0; i < sizeof(marks) / sizeof(*marks); ++i) if (wcsstr(text, marks[i])) return 1;
    return 0;
}

int share_lan_address(char *out, size_t count) {
    if (!out || !count) return 0;
    *out = 0;
    ULONG flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    ULONG size = 16384, result = ERROR_BUFFER_OVERFLOW;
    IP_ADAPTER_ADDRESSES *list = NULL;
    for (int i = 0; i < 4 && result == ERROR_BUFFER_OVERFLOW; ++i) {
        free(list);
        list = malloc(size);
        if (!list) return 0;
        result = GetAdaptersAddresses(AF_INET, flags, NULL, list, &size);
    }
    ULONG best = ULONG_MAX;
    for (IP_ADAPTER_ADDRESSES *adapter = result == NO_ERROR ? list : NULL; adapter; adapter = adapter->Next) {
        if (adapter->OperStatus != IfOperStatusUp || adapter->IfType == IF_TYPE_SOFTWARE_LOOPBACK
            || adapter->IfType == IF_TYPE_TUNNEL || virtual_adapter(adapter)) continue;
        int gateway = 0;
        for (IP_ADAPTER_GATEWAY_ADDRESS_LH *g = adapter->FirstGatewayAddress; g; g = g->Next) {
            if (g->Address.lpSockaddr->sa_family == AF_INET
                && ((struct sockaddr_in *)g->Address.lpSockaddr)->sin_addr.s_addr) gateway = 1;
        }
        if (!gateway || !adapter->FirstUnicastAddress || adapter->Ipv4Metric >= best) continue;
        struct sockaddr_in *ip = (struct sockaddr_in *)adapter->FirstUnicastAddress->Address.lpSockaddr;
        char text[16];
        if (ip->sin_family == AF_INET && inet_ntop(AF_INET, &ip->sin_addr, text, sizeof(text)) && strlen(text) < count) {
            strcpy(out, text);
            best = adapter->Ipv4Metric;
        }
    }
    free(list);
    return *out != 0;
}
