/* Delta Share server engine. The interface is fixed by docs\CONTRACT.md. */
#ifndef DELTA_SHARE_H
#define DELTA_SHARE_H
#include <stddef.h>
#include <wchar.h>

typedef struct Share Share;

/* Called with one JSON object (UTF-8) per event, mostly from server threads, and from the calling thread for
   events caused by share_allow, share_offer_file, share_remove_offer and share_disconnect. Calls never overlap.
   The text is only valid during the call. The callback may call the engine (not share_stop), and must not wait
   for a thread that could itself be inside the engine: post a copy to the window and return. */
typedef void (*ShareEvent)(void *context, const char *json_utf8);

typedef struct {
    const wchar_t *save_dir;      /* received files land here; created when missing */
    const wchar_t *web_dir;       /* folder holding index.html, app.js, style.css */
    const char *bind_ip;          /* "127.0.0.1" in tests; the LAN address in the app */
    unsigned short port;          /* 0 = pick a free one */
    ShareEvent on_event; void *context;
} ShareConfig;

Share *share_start(const ShareConfig *config, wchar_t *error, size_t error_count);
void share_stop(Share *share);                                    /* joins every thread; partial files stay */
void share_url(Share *share, char *out, size_t count);            /* http://IP:PORT/#k=KEY */
int  share_allow(Share *share, const char *device_id, int allow); /* 1 = done, 0 = unknown device */
int  share_offer_file(Share *share, const wchar_t *path);         /* returns offer id > 0, 0 on failure */
int  share_remove_offer(Share *share, int offer_id);              /* 1 = removed */
int  share_set_theme(Share *share, const char *name);             /* midnight, caramella, grid or ocean; 1 = set */
int  share_send_text(Share *share, const char *utf8);             /* returns message id > 0, 0 on failure */
void share_disconnect(Share *share);                              /* forget the phone */
char *share_snapshot(Share *share);                               /* JSON, free() it: state for the window */
int  share_lan_address(char *out, size_t count);                  /* IPv4 of the adapter with a default gateway */

#endif
