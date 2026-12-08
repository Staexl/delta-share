/* Socket input/output and HTTP/1.1 request parsing for one connection. Every response closes it. */
#ifndef DELTA_SHARE_HTTP_H
#define DELTA_SHARE_HTTP_H
#include <winsock2.h>
#include <windows.h>
#include <stdint.h>

#define HTTP_HEAD_LIMIT 16384

#ifndef SHARE_IDLE_MS
#define SHARE_IDLE_MS 30000u              /* read/write idle, and the whole request head */
#endif

typedef struct Conn Conn;
struct Conn {
    SOCKET socket;
    volatile LONG *stopping;
    int (*aborted)(Conn *conn);           /* optional: the transfer was withdrawn */
    void *owner;                          /* for `aborted` and the router */
    uint32_t address;                     /* peer IPv4, network order */
    char head[HTTP_HEAD_LIMIT + 1];
    int received;                         /* bytes in head[], request head plus the start of the body */
    int body_at;                          /* next unread body byte already in head[] */
    /* parsed request; all strings point into head[] */
    const char *method, *target, *query;  /* query is "" when absent */
    const char *host, *origin, *key, *device, *range, *expect;
    int has_transfer_encoding, has_length;
    uint64_t length, taken;               /* declared body size, body bytes handed out */
};

/* 0 = parsed, -1 = close without answering, otherwise the HTTP status to answer with. */
int http_read_request(Conn *conn);

/* Up to `size` body bytes; 0 when the declared body is complete, -1 on disconnect, timeout or abort. */
int http_read_body(Conn *conn, void *buffer, int size, ULONGLONG deadline);

int http_send(Conn *conn, const void *data, size_t size);                          /* 1 = all sent */
int http_send_head(Conn *conn, int status, const char *type, uint64_t length, const char *extra);
void http_reply(Conn *conn, int status, const char *type, const void *body, size_t length);
void http_error(Conn *conn, int status, const char *sentence);                     /* {"error":sentence} */
void http_finish(Conn *conn);             /* lets the peer read the answer, then closes the socket */

#endif
