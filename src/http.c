#include "http.h"
#include <stdio.h>
#include <string.h>

#define SLICE_MS 100
#define DRAIN_IDLE_MS 5000
#define DRAIN_TOTAL_MS 30000
#define DRAIN_BYTES (64u * 1024 * 1024)

static int halted(Conn *conn) {
    return InterlockedCompareExchange(conn->stopping, 0, 0) || (conn->aborted && conn->aborted(conn));
}

/* Waits until the socket is ready. Returns 0 on stop, abort, error or when `deadline` passes. */
static int wait_ready(Conn *conn, int writing, ULONGLONG deadline) {
    for (;;) {
        if (halted(conn)) return 0;
        fd_set set;
        FD_ZERO(&set);
        FD_SET(conn->socket, &set);
        struct timeval slice = { 0, SLICE_MS * 1000 };
        int ready = select(0, writing ? NULL : &set, writing ? &set : NULL, NULL, &slice);
        if (ready > 0) return 1;
        if (ready < 0 || GetTickCount64() >= deadline) return 0;
    }
}

/* One receive: >0 bytes, 0 at end of stream, -1 on failure. The idle limit and `deadline` both apply. */
static int receive(Conn *conn, void *buffer, int size, ULONGLONG deadline) {
    ULONGLONG idle = GetTickCount64() + SHARE_IDLE_MS;
    if (deadline > idle) deadline = idle;
    for (;;) {
        if (halted(conn)) return -1;
        int got = recv(conn->socket, buffer, size, 0);
        if (got >= 0) return got;
        if (WSAGetLastError() != WSAEWOULDBLOCK || !wait_ready(conn, 0, deadline)) return -1;
    }
}

int http_send(Conn *conn, const void *data, size_t size) {
    const char *cursor = data;
    ULONGLONG idle = GetTickCount64() + SHARE_IDLE_MS;
    while (size) {
        if (halted(conn)) return 0;
        int piece = size > 262144 ? 262144 : (int)size;
        int sent = send(conn->socket, cursor, piece, 0);
        if (sent > 0) {
            cursor += sent;
            size -= (size_t)sent;
            idle = GetTickCount64() + SHARE_IDLE_MS;
        } else if (WSAGetLastError() != WSAEWOULDBLOCK || !wait_ready(conn, 1, idle)) return 0;
    }
    return 1;
}

static int token_char(unsigned char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || (c && strchr("!#$%&'*+-.^_`|~", c));
}

/* Stores a header that may appear only once. */
static int once(const char **slot, const char *value) {
    if (*slot) return 0;
    *slot = value;
    return 1;
}

static int parse_head(Conn *conn, char *end) {
    char *line = conn->head;
    char *stop = strstr(line, "\r\n");
    if (!stop) return 400;
    *stop = 0;
    char *target = strchr(line, ' ');
    if (!target) return 400;
    *target++ = 0;
    char *version = strchr(target, ' ');
    if (!version) return 400;
    *version++ = 0;
    if (!*line || strncmp(version, "HTTP/1.", 7) || (version[7] != '0' && version[7] != '1') || version[8]) return 400;
    if (*target != '/') return 400;
    for (const unsigned char *c = (const unsigned char *)line; *c; ++c) if (!token_char(*c)) return 400;
    for (const unsigned char *c = (const unsigned char *)target; *c; ++c) if (*c <= 0x20 || *c >= 0x7f) return 400;
    conn->method = line;
    conn->target = target;
    conn->query = "";
    char *mark = strchr(target, '?');
    if (mark) { *mark = 0; conn->query = mark + 1; }

    const char *length = NULL;
    for (line = stop + 2; line < end; line = stop + 2) {
        stop = strstr(line, "\r\n");
        if (!stop) return 400;
        *stop = 0;
        char *colon = line;
        while (token_char((unsigned char)*colon)) ++colon;
        if (colon == line || *colon != ':') return 400;     /* also rejects folded lines */
        *colon = 0;
        char *value = colon + 1;
        while (*value == ' ' || *value == '\t') ++value;
        char *tail = value + strlen(value);
        while (tail > value && (tail[-1] == ' ' || tail[-1] == '\t')) *--tail = 0;
        for (const unsigned char *c = (const unsigned char *)value; *c; ++c) {
            if ((*c < 0x20 && *c != '\t') || *c == 0x7f) return 400;
        }
        int ok = 1;
        if (!_stricmp(line, "host")) ok = once(&conn->host, value);
        else if (!_stricmp(line, "origin")) ok = once(&conn->origin, value);
        else if (!_stricmp(line, "x-delta-key")) ok = once(&conn->key, value);
        else if (!_stricmp(line, "x-delta-device")) ok = once(&conn->device, value);
        else if (!_stricmp(line, "content-length")) ok = once(&length, value);
        else if (!_stricmp(line, "range")) ok = once(&conn->range, value);
        else if (!_stricmp(line, "expect")) ok = once(&conn->expect, value);
        else if (!_stricmp(line, "transfer-encoding")) conn->has_transfer_encoding = 1;
        if (!ok) return 400;
    }
    if (length) {
        size_t digits = strspn(length, "0123456789");
        if (!digits || length[digits] || digits > 15) return 400;
        for (size_t i = 0; i < digits; ++i) conn->length = conn->length * 10 + (uint64_t)(length[i] - '0');
        conn->has_length = 1;
    }
    return 0;
}

int http_read_request(Conn *conn) {
    ULONGLONG deadline = GetTickCount64() + SHARE_IDLE_MS;
    for (;;) {
        if (conn->received >= HTTP_HEAD_LIMIT) return 431;
        int got = receive(conn, conn->head + conn->received, HTTP_HEAD_LIMIT - conn->received, deadline);
        if (got <= 0) return -1;
        int scan = conn->received > 3 ? conn->received - 3 : 0;
        conn->received += got;
        if (memchr(conn->head + conn->received - got, 0, (size_t)got)) {
            /* A NUL is only legal after the head, in the body. */
            char *zero = memchr(conn->head, 0, (size_t)conn->received);
            conn->head[conn->received] = 0;
            char *found = strstr(conn->head, "\r\n\r\n");
            if (!found || found + 4 > zero) return 400;
        }
        conn->head[conn->received] = 0;
        char *found = strstr(conn->head + scan, "\r\n\r\n");
        if (found) {
            conn->body_at = (int)(found - conn->head) + 4;
            return parse_head(conn, found + 2);
        }
    }
}

int http_read_body(Conn *conn, void *buffer, int size, ULONGLONG deadline) {
    uint64_t left = conn->length - conn->taken;
    if (!left) return 0;
    if ((uint64_t)size > left) size = (int)left;
    int buffered = conn->received - conn->body_at;
    if (buffered > 0) {
        if (size > buffered) size = buffered;
        memcpy(buffer, conn->head + conn->body_at, (size_t)size);
        conn->body_at += size;
    } else {
        if (halted(conn) || GetTickCount64() >= deadline) return -1;
        size = receive(conn, buffer, size, deadline);
        if (size <= 0) return -1;
    }
    conn->taken += (uint64_t)size;
    return size;
}

static const char *reason(int status) {
    switch (status) {
        case 200: return "OK";
        case 206: return "Partial Content";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 409: return "Conflict";
        case 411: return "Length Required";
        case 413: return "Content Too Large";
        case 416: return "Range Not Satisfiable";
        case 429: return "Too Many Requests";
        case 431: return "Request Header Fields Too Large";
        case 501: return "Not Implemented";
        case 503: return "Service Unavailable";
        case 507: return "Insufficient Storage";
        default: return "Internal Server Error";
    }
}

int http_send_head(Conn *conn, int status, const char *type, uint64_t length, const char *extra) {
    char head[2048];
    int used = snprintf(head, sizeof(head),
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %llu\r\n"
        "X-Content-Type-Options: nosniff\r\n"
        "Cache-Control: no-store\r\n"
        "Referrer-Policy: no-referrer\r\n"
        "Content-Security-Policy: default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'\r\n"
        "Connection: close\r\n"
        "%s\r\n",
        status, reason(status), type, (unsigned long long)length, extra ? extra : "");
    if (used < 0 || used >= (int)sizeof(head)) return 0;
    return http_send(conn, head, (size_t)used);
}

void http_reply(Conn *conn, int status, const char *type, const void *body, size_t length) {
    if (http_send_head(conn, status, type, length, NULL)) http_send(conn, body, length);
}

void http_error(Conn *conn, int status, const char *sentence) {
    char body[256];
    int length = snprintf(body, sizeof(body), "{\"error\":\"%s\"}", sentence);
    http_reply(conn, status, "application/json; charset=utf-8", body, (size_t)length);
}

void http_finish(Conn *conn) {
    /* Closing with unread input makes Windows reset the connection, and the peer loses the answer. */
    conn->aborted = NULL;
    shutdown(conn->socket, SD_SEND);
    int complete = conn->method && conn->taken == conn->length && !conn->has_transfer_encoding;
    ULONGLONG end = GetTickCount64() + DRAIN_TOTAL_MS;
    char sink[16384];
    size_t total = 0;
    while (total < DRAIN_BYTES && GetTickCount64() < end && !halted(conn)) {
        int got = recv(conn->socket, sink, sizeof(sink), 0);
        if (got > 0) total += (size_t)got;
        else if (!got || WSAGetLastError() != WSAEWOULDBLOCK || complete
                 || !wait_ready(conn, 0, GetTickCount64() + DRAIN_IDLE_MS)) break;
    }
    closesocket(conn->socket);
}
