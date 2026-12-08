/* Includes Microsoft's WebView2 SDK header in C mode (COM macros), and declares what main.c and host.c share.
 * The pragma marks the SDK header as a system header so its MSVC-specific pragmas do not warn under GCC. */
#ifndef DS_WV2_H
#define DS_WV2_H
#pragma GCC system_header
#ifndef COBJMACROS
#define COBJMACROS
#endif
#ifndef CINTERFACE
#define CINTERFACE
#endif
#include <windows.h>
#include "WebView2.h"

#define DS_PATH 1040
#define DS_WINDOW_CLASS L"DeltaShareWindow"
#define DS_MUTEX_NAME L"Local\\DeltaShare.SingleInstance"
#define DS_LINK 8001

typedef struct {
    wchar_t state_dir[DS_PATH];   /* %LOCALAPPDATA%\DeltaShare, or --webdata: unpacked pages and browser profile */
    wchar_t save_dir[DS_PATH];    /* received files */
    char bind_ip[64];             /* --bind; empty means the LAN address */
} AppConfig;

/* host.c */
int host_run(HINSTANCE instance, int show, const AppConfig *config);
void host_make_directories(const wchar_t *path);

/* main.c: handing a link to Delta Downloader */
int delta_find(wchar_t *exe, size_t count);                        /* 1 = installed, exe holds its path */
int delta_link_ok(const wchar_t *url);                             /* http(s), no quotes, spaces or controls */
int delta_link_in(const wchar_t *text, wchar_t *url, size_t count);/* the one link in a message */
int delta_command(wchar_t *out, size_t count, const wchar_t *exe, const wchar_t *url);
int delta_add(const wchar_t *url);
#endif
