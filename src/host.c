/* The Delta Share window: hosts the WebView2 page (ui\) and connects it to the server engine (share.h).
 * All WebView2 calls stay on this (STA) thread. Engine events arrive on server threads: they are copied and
 * posted to the window, and nothing else happens there. Trimmed from Delta Player's host.
 *
 * Page -> host: {cmd: hello | retry | allow | disconnect | addFiles | drop | remove | send | reveal | openFolder
 *                | copy | download | theme}
 * Host -> page: {type:"state", info, share}, {type:"event", event}, {type:"notice", text}, {type:"sent", ok, text} */
#include "wv2.h"
#include <dwmapi.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <shobjidl.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include "json.h"
#include "share.h"

#define WM_DS_COMMAND (WM_APP + 1)   /* lParam: Command* from the page */
#define WM_DS_EVENT (WM_APP + 2)     /* lParam: heap UTF-16 JSON from the engine */
#define UI_ORIGIN L"https://share.delta/"
#define RESOURCE_LOADER 250
#define RESOURCE_MANIFEST 299

#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif
#define DS_DWMWA_BORDER_COLOR 34
#define DS_DWMWA_CAPTION_COLOR 35
#define DS_DWMWA_TEXT_COLOR 36

typedef HRESULT (STDAPICALLTYPE *CreateEnvironmentFunction)(PCWSTR browser_folder, PCWSTR user_data_folder,
    ICoreWebView2EnvironmentOptions *options, ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *handler);

typedef struct { wchar_t *json; wchar_t *paths; } Command;   /* paths: dropped files, '\n' separated */

static HWND g_window;
static HINSTANCE g_instance;
static const AppConfig *g_config;
static ICoreWebView2Environment *g_environment;
static ICoreWebView2Controller *g_controller;
static ICoreWebView2 *g_view;
static Share *g_share;
static wchar_t g_start_error[256];   /* "network", or why the engine would not start */
static int g_exit_code;

/* The four themes. canvas and text colour the caption, the window behind the page and the page's first frame. */
typedef struct { const char *name; const wchar_t *wide; COLORREF canvas, text; BOOL dark; } Theme;
static const Theme THEMES[] = {
    { "midnight",  L"midnight",  RGB(0x07, 0x14, 0x26), RGB(0xE4, 0xEE, 0xFC), TRUE },
    { "caramella", L"caramella", RGB(0xFF, 0xE2, 0xF7), RGB(0x35, 0x11, 0x49), FALSE },
    { "grid",      L"grid",      RGB(0xFF, 0xFF, 0xFF), RGB(0x0B, 0x0B, 0x0C), FALSE },
    { "ocean",     L"ocean",     RGB(0x18, 0x11, 0x1D), RGB(0xFB, 0xEE, 0xF6), TRUE },
};
static const Theme *g_theme = &THEMES[0];
static HBRUSH g_background;

/* ------------------------------------------------------------ small helpers */

static void join(wchar_t *out, const wchar_t *base, const wchar_t *name) {
    size_t length = wcslen(base);
    swprintf(out, DS_PATH, L"%ls%ls%ls", base, length && base[length - 1] != L'\\' ? L"\\" : L"", name);
}

void host_make_directories(const wchar_t *path) {
    wchar_t partial[DS_PATH];
    wcsncpy(partial, path, DS_PATH - 1);
    partial[DS_PATH - 1] = 0;
    if (wcslen(partial) < 3) return;
    for (wchar_t *cursor = partial + 3; *cursor; ++cursor) {
        if (*cursor != L'\\' && *cursor != L'/') continue;
        wchar_t saved = *cursor;
        *cursor = 0;
        CreateDirectoryW(partial, NULL);
        *cursor = saved;
    }
    CreateDirectoryW(partial, NULL);
}

static wchar_t *widen(const char *utf8) {
    int length = utf8 ? MultiByteToWideChar(CP_UTF8, 0, utf8, -1, NULL, 0) : 0;
    wchar_t *out = length > 0 ? malloc((size_t)length * sizeof(wchar_t)) : NULL;
    if (out) MultiByteToWideChar(CP_UTF8, 0, utf8, -1, out, length);
    return out;
}

static char *narrow(const wchar_t *text) {
    int length = text ? WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL) : 0;
    char *out = length > 0 ? malloc((size_t)length) : NULL;
    if (out) WideCharToMultiByte(CP_UTF8, 0, text, -1, out, length, NULL, NULL);
    return out;
}

/* ------------------------------------------------------------ embedded files */

static const void *find_resource(int id, DWORD *size) {
    HRSRC found = FindResourceW(g_instance, MAKEINTRESOURCEW(id), (LPCWSTR)RT_RCDATA);
    if (!found) return NULL;
    HGLOBAL loaded = LoadResource(g_instance, found);
    if (!loaded) return NULL;
    *size = SizeofResource(g_instance, found);
    return LockResource(loaded);
}

static int write_file(const wchar_t *path, const void *data, DWORD size) {
    HANDLE file = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return 0;
    DWORD written = 0;
    int ok = WriteFile(file, data, size, &written, NULL) && written == size;
    CloseHandle(file);
    return ok;
}

/* The build embeds ui\ (as ui/...) and phone\ (as web/...) plus a manifest of "id<TAB>path" lines. */
static int manifest_next(const char **cursor, const char *end, int *id, char *relative, size_t count) {
    while (*cursor < end) {
        const char *line = *cursor, *line_end = memchr(line, '\n', (size_t)(end - line));
        if (!line_end) line_end = end;
        *cursor = line_end + 1;
        const char *tab = memchr(line, '\t', (size_t)(line_end - line));
        if (!tab) continue;
        size_t length = (size_t)(line_end - tab - 1);
        *id = atoi(line);
        if (*id <= 0 || !length || length >= count) continue;
        memcpy(relative, tab + 1, length);
        relative[length] = 0;
        return 1;
    }
    return 0;
}

/* The engine serves the phone page from disk, so web/ is unpacked into the state folder on every launch and always
 * matches this executable. The window's own page (ui/) stays in memory: see "the window's own page" below. */
static int extract_pages(void) {
    DWORD manifest_size = 0;
    const char *manifest = find_resource(RESOURCE_MANIFEST, &manifest_size);
    if (!manifest) return 0;
    const char *cursor = manifest, *end = manifest + manifest_size;
    int failed = 0, extracted = 0, id;
    char relative[260];
    while (manifest_next(&cursor, end, &id, relative, sizeof(relative))) {
        if (strncmp(relative, "web/", 4) || strstr(relative, "..") || strchr(relative, ':')) continue;
        wchar_t wide[260], path[DS_PATH], folder[DS_PATH];
        MultiByteToWideChar(CP_UTF8, 0, relative, -1, wide, 260);
        for (wchar_t *c = wide; *c; ++c) if (*c == L'/') *c = L'\\';
        join(path, g_config->state_dir, wide);
        wcscpy(folder, path);
        wchar_t *slash = wcsrchr(folder, L'\\');
        if (slash) { *slash = 0; host_make_directories(folder); }
        DWORD size = 0;
        const void *data = find_resource(id, &size);
        if (data && write_file(path, data, size)) ++extracted; else ++failed;
    }
    return extracted > 0 && !failed;
}

/* ------------------------------------------------------------ the window's own page
 * https://share.delta/<name> is answered by this process from the files embedded in it. Not
 * SetVirtualHostNameToFolderMapping: since December 2026 the engine reads mapped folders from its sandboxed network
 * service, which is refused (ERR_ACCESS_DENIED) for folders it was not granted, %LOCALAPPDATA% included. */

/* Only a plain file name directly under the origin that the manifest lists as ui/<name>; NULL for anything else.
 * Nothing here touches the disk, so there is no path to traverse. */
static const void *page_file(const wchar_t *uri, DWORD *size, const wchar_t **type) {
    size_t origin = wcslen(UI_ORIGIN), used = 3;
    if (_wcsnicmp(uri, UI_ORIGIN, origin)) return NULL;
    char wanted[80] = "ui/";
    for (const wchar_t *c = uri + origin; *c && *c != L'?' && *c != L'#'; ++c) {
        if (used + 1 >= sizeof(wanted)) return NULL;
        if (!((*c >= L'a' && *c <= L'z') || (*c >= L'0' && *c <= L'9') || *c == L'-' || *c == L'.')) return NULL;
        wanted[used++] = (char)*c;
    }
    wanted[used] = 0;
    if (used == 3) strcpy(wanted, "ui/index.html");

    DWORD manifest_size = 0;
    const char *manifest = find_resource(RESOURCE_MANIFEST, &manifest_size);
    if (!manifest) return NULL;
    const char *cursor = manifest, *end = manifest + manifest_size;
    int id;
    char relative[260];
    while (manifest_next(&cursor, end, &id, relative, sizeof(relative))) {
        if (strcmp(relative, wanted)) continue;
        const char *dot = strrchr(wanted, '.');
        *type = dot && !strcmp(dot, ".html") ? L"text/html; charset=utf-8"
            : dot && !strcmp(dot, ".js") ? L"text/javascript; charset=utf-8"
            : dot && !strcmp(dot, ".css") ? L"text/css; charset=utf-8"
            : L"application/octet-stream";
        return find_resource(id, size);
    }
    return NULL;
}

static HMODULE load_webview_loader(void) {
    wchar_t path[DS_PATH], folder[DS_PATH];
    DWORD size = 0;
    const void *data = find_resource(RESOURCE_LOADER, &size);
    if (!data) return NULL;
    join(folder, g_config->state_dir, L"runtime");
    host_make_directories(folder);
    join(path, folder, L"WebView2Loader.dll");
    /* Written every time (unless in use), so a file someone swapped in does not get loaded. */
    write_file(path, data, size);
    WIN32_FILE_ATTRIBUTE_DATA existing;
    if (!GetFileAttributesExW(path, GetFileExInfoStandard, &existing) || existing.nFileSizeLow != size) return NULL;
    return LoadLibraryW(path);
}

/* ------------------------------------------------------------ theme */

static const Theme *theme_named(const char *name) {
    for (size_t i = 0; i < sizeof(THEMES) / sizeof(*THEMES); ++i)
        if (!strcmp(name, THEMES[i].name)) return &THEMES[i];
    return NULL;
}

/* The choice is one word in <state folder>\theme.txt. Anything else there means the default. */
static void load_theme(void) {
    wchar_t path[DS_PATH];
    char name[32] = "";
    DWORD got = 0;
    join(path, g_config->state_dir, L"theme.txt");
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return;
    if (!ReadFile(file, name, sizeof(name) - 1, &got, NULL)) got = 0;
    CloseHandle(file);
    name[got] = 0;
    name[strcspn(name, " \r\n\t")] = 0;
    const Theme *found = theme_named(name);
    if (found) g_theme = found;
}

static void save_theme(void) {
    wchar_t path[DS_PATH];
    join(path, g_config->state_dir, L"theme.txt");
    write_file(path, g_theme->name, (DWORD)strlen(g_theme->name));
}

/* Caption, the brush behind the page, the browser's own background and the engine (which tells the phone). */
static void apply_theme(void) {
    COLORREF canvas = g_theme->canvas, text = g_theme->text;
    BOOL dark = g_theme->dark;
    DwmSetWindowAttribute(g_window, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    DwmSetWindowAttribute(g_window, DS_DWMWA_CAPTION_COLOR, &canvas, sizeof(canvas));
    DwmSetWindowAttribute(g_window, DS_DWMWA_TEXT_COLOR, &text, sizeof(text));
    DwmSetWindowAttribute(g_window, DS_DWMWA_BORDER_COLOR, &canvas, sizeof(canvas));
    HBRUSH brush = CreateSolidBrush(canvas);
    if (brush) {
        SetClassLongPtrW(g_window, GCLP_HBRBACKGROUND, (LONG_PTR)brush);
        if (g_background) DeleteObject(g_background);
        g_background = brush;
    }
    ICoreWebView2Controller2 *controller2 = NULL;
    if (g_controller && SUCCEEDED(ICoreWebView2Controller_QueryInterface(g_controller, &IID_ICoreWebView2Controller2, (void **)&controller2)) && controller2) {
        COREWEBVIEW2_COLOR color = { 255, GetRValue(canvas), GetGValue(canvas), GetBValue(canvas) };
        ICoreWebView2Controller2_put_DefaultBackgroundColor(controller2, color);
        ICoreWebView2Controller2_Release(controller2);
    }
    if (g_share) share_set_theme(g_share, g_theme->name);
}

/* ------------------------------------------------------------ page messaging */

static void post_now(const wchar_t *json) {
    if (json && g_view) ICoreWebView2_PostWebMessageAsJson(g_view, json);
}

static void post_out(JsonOut *out) {
    wchar_t *json = jo_take(out);
    post_now(json);
    free(json);
}

static void notice(const wchar_t *text) {
    JsonOut o;
    jo_init(&o);
    jo_begin_object(&o);
    jo_kstring(&o, L"type", L"notice");
    jo_kstring(&o, L"text", text);
    jo_end_object(&o);
    post_out(&o);
}

/* The whole picture: what the host knows, then the engine's snapshot. */
static void post_state(void) {
    JsonOut o;
    wchar_t exe[DS_PATH];
    jo_init(&o);
    jo_begin_object(&o);
    jo_kbool(&o, L"ready", g_share != NULL);
    jo_kstring(&o, L"error", g_share ? L"" : g_start_error);
    jo_kbool(&o, L"delta", delta_find(exe, DS_PATH));
    jo_kstring(&o, L"theme", g_theme->wide);   /* here too: the window has a theme even when sharing cannot start */
    jo_end_object(&o);
    wchar_t *info = jo_take(&o);
    char *snapshot = g_share ? share_snapshot(g_share) : NULL;
    wchar_t *share = widen(snapshot);
    free(snapshot);
    if (info) {
        size_t count = wcslen(info) + (share ? wcslen(share) : 4) + 64;
        wchar_t *message = malloc(count * sizeof(wchar_t));
        if (message) {
            swprintf(message, count, L"{\"type\":\"state\",\"info\":%ls,\"share\":%ls}", info, share ? share : L"null");
            post_now(message);
            free(message);
        }
    }
    free(info);
    free(share);
}

/* Parsed snapshot for the host's own lookups, so the page never has to hand back a path or a link. */
static JsonValue *snapshot_json(void) {
    char *snapshot = g_share ? share_snapshot(g_share) : NULL;
    wchar_t *text = widen(snapshot);
    free(snapshot);
    JsonValue *json = text ? json_parse(text) : NULL;
    free(text);
    return json;
}

static const JsonValue *find_by_id(const JsonValue *snapshot, const wchar_t *list, double id) {
    const JsonValue *array = snapshot ? json_member(snapshot, list) : NULL;
    for (const JsonValue *item = array ? array->child : NULL; item; item = item->next)
        if (json_number(item, L"id", -1) == id) return item;
    return NULL;
}

/* ------------------------------------------------------------ the engine */

/* Server threads (and sometimes this one): copy, post, return. */
static void on_share_event(void *context, const char *json) {
    wchar_t *copy = widen(json);
    if (copy && !PostMessageW((HWND)context, WM_DS_EVENT, 0, (LPARAM)copy)) free(copy);
}

static void start_sharing(void) {
    if (g_share) return;
    char ip[64];
    if (g_config->bind_ip[0]) snprintf(ip, sizeof(ip), "%s", g_config->bind_ip);
    else if (!share_lan_address(ip, sizeof(ip))) {
        wcscpy(g_start_error, L"network");
        return;
    }
    wchar_t web[DS_PATH], error[256] = L"";
    join(web, g_config->state_dir, L"web");
    ShareConfig config = { .save_dir = g_config->save_dir, .web_dir = web, .bind_ip = ip, .port = 0,
        .on_event = on_share_event, .context = g_window };
    g_share = share_start(&config, error, 256);
    if (!g_share) wcscpy(g_start_error, *error ? error : L"The server could not start.");
    else share_set_theme(g_share, g_theme->name);
}

static void handle_event(HWND window, const wchar_t *json) {
    size_t count = wcslen(json) + 40;
    wchar_t *message = malloc(count * sizeof(wchar_t));
    if (message) {
        swprintf(message, count, L"{\"type\":\"event\",\"event\":%ls}", json);
        post_now(message);
        free(message);
    }
    JsonValue *event = json_parse(json);
    if (!event) return;
    const wchar_t *name = json_text(event, L"event", L""), *state = json_text(event, L"state", L"");
    /* Progress is drawn from the event itself; offers only change from this window's own commands, which post
       the state themselves. Everything else changes the picture. */
    if (wcscmp(name, L"download") && wcscmp(name, L"offers") && (wcscmp(name, L"upload") || wcscmp(state, L"active"))) post_state();
    if ((!wcscmp(name, L"request") || !wcscmp(name, L"message")) && GetForegroundWindow() != window) {
        FLASHWINFO flash = { sizeof(flash), window, FLASHW_TRAY | FLASHW_TIMERNOFG, 0, 0 };
        FlashWindowEx(&flash);
    }
    json_free(event);
}

/* ------------------------------------------------------------ files */

/* Offers each '\n' separated path once. Returns how many could not be offered. */
static int offer_paths(wchar_t *list) {
    int skipped = 0;
    while (g_share && list && *list) {
        wchar_t *next = wcschr(list, L'\n');
        if (next) *next++ = 0;
        JsonValue *snapshot = snapshot_json();
        const JsonValue *offers = snapshot ? json_member(snapshot, L"offers") : NULL;
        int known = 0;
        for (const JsonValue *offer = offers ? offers->child : NULL; offer && !known; offer = offer->next)
            known = !_wcsicmp(json_text(offer, L"path", L""), list);
        json_free(snapshot);
        if (*list && !known && !share_offer_file(g_share, list)) ++skipped;
        list = next;
    }
    return skipped;
}

static void append_line(wchar_t **list, size_t *used, const wchar_t *path) {
    size_t length = wcslen(path);
    wchar_t *grown = realloc(*list, (*used + length + 2) * sizeof(wchar_t));
    if (!grown) return;
    *list = grown;
    if (*used) grown[(*used)++] = L'\n';
    wmemcpy(grown + *used, path, length + 1);
    *used += length;
}

static wchar_t *pick_files(HWND owner) {
    IFileOpenDialog *dialog = NULL;
    wchar_t *list = NULL;
    size_t used = 0;
    if (FAILED(CoCreateInstance(&CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER, &IID_IFileOpenDialog, (void **)&dialog))) return NULL;
    DWORD options = 0;
    IFileOpenDialog_GetOptions(dialog, &options);
    IFileOpenDialog_SetOptions(dialog, options | FOS_ALLOWMULTISELECT | FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST);
    IFileOpenDialog_SetTitle(dialog, L"Offer files to your phone");
    if (SUCCEEDED(IFileOpenDialog_Show(dialog, owner))) {
        IShellItemArray *items = NULL;
        if (SUCCEEDED(IFileOpenDialog_GetResults(dialog, &items)) && items) {
            DWORD count = 0;
            IShellItemArray_GetCount(items, &count);
            for (DWORD i = 0; i < count; ++i) {
                IShellItem *item = NULL;
                LPWSTR path = NULL;
                if (FAILED(IShellItemArray_GetItemAt(items, i, &item))) continue;
                if (SUCCEEDED(IShellItem_GetDisplayName(item, SIGDN_FILESYSPATH, &path))) {
                    append_line(&list, &used, path);
                    CoTaskMemFree(path);
                }
                IShellItem_Release(item);
            }
            IShellItemArray_Release(items);
        }
    }
    IFileOpenDialog_Release(dialog);
    return list;
}

static void open_folder(HWND window) {
    host_make_directories(g_config->save_dir);
    DWORD attributes = GetFileAttributesW(g_config->save_dir);
    if (attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY))
        ShellExecuteW(window, L"explore", g_config->save_dir, NULL, NULL, SW_SHOWNORMAL);
}

/* Selects a received file in Explorer. Only a plain name inside the save folder is ever used. */
static void reveal_upload(HWND window, double id) {
    JsonValue *snapshot = snapshot_json();
    const JsonValue *upload = find_by_id(snapshot, L"uploads", id);
    const wchar_t *name = upload ? json_text(upload, L"savedAs", L"") : L"";
    if (*name && !wcschr(name, L'\\') && !wcschr(name, L'/') && !wcschr(name, L':')
        && wcslen(g_config->save_dir) + wcslen(name) + 2 < DS_PATH) {
        wchar_t path[DS_PATH];
        join(path, g_config->save_dir, name);
        PIDLIST_ABSOLUTE item = NULL;
        if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES && SUCCEEDED(SHParseDisplayName(path, NULL, &item, 0, NULL))) {
            SHOpenFolderAndSelectItems(item, 0, NULL, 0);
            CoTaskMemFree(item);
        } else {
            notice(L"That file has been moved or deleted.");
            open_folder(window);
        }
    }
    json_free(snapshot);
}

static int copy_text(HWND window, const wchar_t *text) {
    size_t length = wcslen(text), extra = 0;
    for (size_t i = 0; i < length; ++i) if (text[i] == L'\n' && (!i || text[i - 1] != L'\r')) ++extra;
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, (length + extra + 1) * sizeof(wchar_t));
    wchar_t *out = memory ? GlobalLock(memory) : NULL;
    if (!out) { if (memory) GlobalFree(memory); return 0; }
    for (size_t i = 0; i < length; ++i) {
        if (text[i] == L'\n' && (!i || text[i - 1] != L'\r')) *out++ = L'\r';
        *out++ = text[i];
    }
    *out = 0;
    GlobalUnlock(memory);
    int ok = 0;
    if (OpenClipboard(window)) {
        EmptyClipboard();
        ok = SetClipboardData(CF_UNICODETEXT, memory) != NULL;
        CloseClipboard();
    }
    if (!ok) GlobalFree(memory);
    return ok;
}

/* ------------------------------------------------------------ commands from the page */

static void handle_command(HWND window, Command *command) {
    JsonValue *message = json_parse(command->json);
    if (!message || message->type != JSON_OBJECT) { json_free(message); return; }
    const wchar_t *name = json_text(message, L"cmd", L"");
    double id = json_number(message, L"id", -1);

    if (!wcscmp(name, L"hello")) post_state();
    else if (!wcscmp(name, L"retry")) { start_sharing(); post_state(); }
    else if (!wcscmp(name, L"openFolder")) open_folder(window);
    else if (!wcscmp(name, L"theme")) {
        char *wanted = narrow(json_text(message, L"theme", L""));
        const Theme *theme = wanted ? theme_named(wanted) : NULL;
        free(wanted);
        if (theme) {
            g_theme = theme;
            save_theme();
            apply_theme();
            post_state();
        }
    }
    else if (!wcscmp(name, L"copy")) {
        if (!copy_text(window, json_text(message, L"text", L""))) notice(L"The clipboard is busy. Try again.");
    } else if (!g_share) post_state();
    else if (!wcscmp(name, L"allow")) {
        char *device = narrow(json_text(message, L"device", L""));
        if (device) share_allow(g_share, device, json_flag(message, L"allow", 0));
        free(device);
        post_state();
    } else if (!wcscmp(name, L"disconnect")) {
        share_disconnect(g_share);
        post_state();
    } else if (!wcscmp(name, L"addFiles") || !wcscmp(name, L"drop")) {
        wchar_t *list = !wcscmp(name, L"drop") ? (command->paths ? _wcsdup(command->paths) : NULL) : pick_files(window);
        if (offer_paths(list)) notice(L"Folders and files that cannot be read were skipped.");
        free(list);
        post_state();
    } else if (!wcscmp(name, L"remove")) {
        if (id > 0 && id < 2147483647.0) share_remove_offer(g_share, (int)id);
        post_state();
    } else if (!wcscmp(name, L"send")) {
        const wchar_t *text = json_text(message, L"text", L"");
        char *utf8 = narrow(text);
        int sent = utf8 && share_send_text(g_share, utf8) > 0;
        free(utf8);
        if (!sent) notice(L"That text could not be sent. The limit is 64 KB.");
        post_state();
        JsonOut o;
        jo_init(&o);
        jo_begin_object(&o);
        jo_kstring(&o, L"type", L"sent");
        jo_kbool(&o, L"ok", sent);
        jo_kstring(&o, L"text", text);
        jo_end_object(&o);
        post_out(&o);
    } else if (!wcscmp(name, L"reveal")) reveal_upload(window, id);
    else if (!wcscmp(name, L"download")) {
        static wchar_t link[DS_LINK];
        JsonValue *snapshot = snapshot_json();
        const JsonValue *entry = find_by_id(snapshot, L"messages", id);
        if (entry && !wcscmp(json_text(entry, L"from", L""), L"phone") && delta_link_in(json_text(entry, L"text", L""), link, DS_LINK)) {
            if (!delta_add(link)) notice(L"Delta Downloader could not be started.");
        } else notice(L"That link cannot be handed to Delta Downloader.");
        json_free(snapshot);
    }
    json_free(message);
}

/* ------------------------------------------------------------ COM callbacks
 * Each handler is a static object: reference counting is a no-op because the objects live for the whole process. */

#define DEFINE_HANDLER_BASE(Interface, tag) \
    static HRESULT STDMETHODCALLTYPE tag##_query(Interface *self, REFIID riid, void **object) { \
        if (!object) return E_POINTER; \
        if (IsEqualIID(riid, &IID_IUnknown) || IsEqualIID(riid, &IID_##Interface)) { *object = self; return S_OK; } \
        *object = NULL; \
        return E_NOINTERFACE; \
    } \
    static ULONG STDMETHODCALLTYPE tag##_add_ref(Interface *self) { return 2; } \
    static ULONG STDMETHODCALLTYPE tag##_release(Interface *self) { return 1; }

/* Reads the paths of the File objects attached to a message. Valid only inside the callback. */
static wchar_t *attached_paths(ICoreWebView2WebMessageReceivedEventArgs *arguments) {
    ICoreWebView2WebMessageReceivedEventArgs2 *arguments2 = NULL;
    ICoreWebView2ObjectCollectionView *objects = NULL;
    wchar_t *list = NULL;
    size_t used = 0;
    if (FAILED(ICoreWebView2WebMessageReceivedEventArgs_QueryInterface(arguments, &IID_ICoreWebView2WebMessageReceivedEventArgs2, (void **)&arguments2)) || !arguments2) return NULL;
    if (SUCCEEDED(ICoreWebView2WebMessageReceivedEventArgs2_get_AdditionalObjects(arguments2, &objects)) && objects) {
        UINT32 count = 0;
        ICoreWebView2ObjectCollectionView_get_Count(objects, &count);
        for (UINT32 i = 0; i < count; ++i) {
            IUnknown *object = NULL;
            ICoreWebView2File *file = NULL;
            LPWSTR path = NULL;
            if (FAILED(ICoreWebView2ObjectCollectionView_GetValueAtIndex(objects, i, &object)) || !object) continue;
            if (SUCCEEDED(IUnknown_QueryInterface(object, &IID_ICoreWebView2File, (void **)&file)) && file) {
                ICoreWebView2File_get_Path(file, &path);
                ICoreWebView2File_Release(file);
            }
            if (path) {
                if (*path) append_line(&list, &used, path);
                CoTaskMemFree(path);
            }
            IUnknown_Release(object);
        }
        ICoreWebView2ObjectCollectionView_Release(objects);
    }
    ICoreWebView2WebMessageReceivedEventArgs2_Release(arguments2);
    return list;
}

DEFINE_HANDLER_BASE(ICoreWebView2WebMessageReceivedEventHandler, message)
static HRESULT STDMETHODCALLTYPE message_invoke(ICoreWebView2WebMessageReceivedEventHandler *self,
        ICoreWebView2 *sender, ICoreWebView2WebMessageReceivedEventArgs *arguments) {
    LPWSTR source = NULL, json = NULL;
    if (FAILED(ICoreWebView2WebMessageReceivedEventArgs_get_Source(arguments, &source)) || !source) return S_OK;
    int ours = !wcsncmp(source, UI_ORIGIN, wcslen(UI_ORIGIN));
    CoTaskMemFree(source);
    if (!ours || FAILED(ICoreWebView2WebMessageReceivedEventArgs_get_WebMessageAsJson(arguments, &json)) || !json) return S_OK;
    Command *command = calloc(1, sizeof(*command));
    if (command) {
        command->json = _wcsdup(json);
        command->paths = attached_paths(arguments);
    }
    CoTaskMemFree(json);
    /* Commands may open modal dialogs, which must not run inside a WebView2 callback. Defer them. */
    if (!command || !command->json || !PostMessageW(g_window, WM_DS_COMMAND, 0, (LPARAM)command)) {
        if (command) { free(command->json); free(command->paths); free(command); }
    }
    return S_OK;
}
static ICoreWebView2WebMessageReceivedEventHandlerVtbl message_table = {
    message_query, message_add_ref, message_release, message_invoke };
static ICoreWebView2WebMessageReceivedEventHandler message_handler = { &message_table };

/* The window shows its own page and nothing else: no navigation, no pop-ups. */
DEFINE_HANDLER_BASE(ICoreWebView2NavigationStartingEventHandler, navigation)
static HRESULT STDMETHODCALLTYPE navigation_invoke(ICoreWebView2NavigationStartingEventHandler *self,
        ICoreWebView2 *sender, ICoreWebView2NavigationStartingEventArgs *arguments) {
    LPWSTR uri = NULL;
    if (FAILED(ICoreWebView2NavigationStartingEventArgs_get_Uri(arguments, &uri)) || !uri) return S_OK;
    if (_wcsnicmp(uri, UI_ORIGIN, wcslen(UI_ORIGIN))) ICoreWebView2NavigationStartingEventArgs_put_Cancel(arguments, TRUE);
    CoTaskMemFree(uri);
    return S_OK;
}
static ICoreWebView2NavigationStartingEventHandlerVtbl navigation_table = {
    navigation_query, navigation_add_ref, navigation_release, navigation_invoke };
static ICoreWebView2NavigationStartingEventHandler navigation_handler = { &navigation_table };

DEFINE_HANDLER_BASE(ICoreWebView2NewWindowRequestedEventHandler, popup)
static HRESULT STDMETHODCALLTYPE popup_invoke(ICoreWebView2NewWindowRequestedEventHandler *self,
        ICoreWebView2 *sender, ICoreWebView2NewWindowRequestedEventArgs *arguments) {
    ICoreWebView2NewWindowRequestedEventArgs_put_Handled(arguments, TRUE);
    return S_OK;
}
static ICoreWebView2NewWindowRequestedEventHandlerVtbl popup_table = {
    popup_query, popup_add_ref, popup_release, popup_invoke };
static ICoreWebView2NewWindowRequestedEventHandler popup_handler = { &popup_table };

DEFINE_HANDLER_BASE(ICoreWebView2WebResourceRequestedEventHandler, resource)
static HRESULT STDMETHODCALLTYPE resource_invoke(ICoreWebView2WebResourceRequestedEventHandler *self,
        ICoreWebView2 *sender, ICoreWebView2WebResourceRequestedEventArgs *arguments) {
    ICoreWebView2WebResourceRequest *request = NULL;
    if (FAILED(ICoreWebView2WebResourceRequestedEventArgs_get_Request(arguments, &request)) || !request) return S_OK;
    LPWSTR uri = NULL;
    IStream *stream = NULL;
    const wchar_t *type = L"text/plain; charset=utf-8";
    if (SUCCEEDED(ICoreWebView2WebResourceRequest_get_Uri(request, &uri)) && uri) {
        DWORD size = 0;
        const void *data = page_file(uri, &size, &type);
        if (data) stream = SHCreateMemStream(data, size);
    }
    wchar_t headers[200];
    swprintf(headers, 200, L"Content-Type: %ls\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff",
        stream ? type : L"text/plain; charset=utf-8");
    ICoreWebView2WebResourceResponse *response = NULL;
    if (g_environment && SUCCEEDED(ICoreWebView2Environment_CreateWebResourceResponse(g_environment, stream, stream ? 200 : 404,
            stream ? L"OK" : L"Not Found", headers, &response)) && response) {
        ICoreWebView2WebResourceRequestedEventArgs_put_Response(arguments, response);
        ICoreWebView2WebResourceResponse_Release(response);
    }
    if (stream) IStream_Release(stream);
    CoTaskMemFree(uri);
    ICoreWebView2WebResourceRequest_Release(request);
    return S_OK;
}
static ICoreWebView2WebResourceRequestedEventHandlerVtbl resource_table = {
    resource_query, resource_add_ref, resource_release, resource_invoke };
static ICoreWebView2WebResourceRequestedEventHandler resource_handler = { &resource_table };

static void resize_view(void) {
    if (!g_controller) return;
    RECT bounds;
    GetClientRect(g_window, &bounds);
    ICoreWebView2Controller_put_Bounds(g_controller, bounds);
}

static void configure_view(void) {
    ICoreWebView2Settings *settings = NULL;
    if (SUCCEEDED(ICoreWebView2_get_Settings(g_view, &settings)) && settings) {
        ICoreWebView2Settings_put_AreDevToolsEnabled(settings, FALSE);
        ICoreWebView2Settings_put_AreDefaultContextMenusEnabled(settings, FALSE);
        ICoreWebView2Settings_put_IsStatusBarEnabled(settings, FALSE);
        ICoreWebView2Settings_put_IsZoomControlEnabled(settings, FALSE);
        ICoreWebView2Settings3 *settings3 = NULL;
        if (SUCCEEDED(ICoreWebView2Settings_QueryInterface(settings, &IID_ICoreWebView2Settings3, (void **)&settings3)) && settings3) {
            ICoreWebView2Settings3_put_AreBrowserAcceleratorKeysEnabled(settings3, FALSE);
            ICoreWebView2Settings3_Release(settings3);
        }
        ICoreWebView2Settings4 *settings4 = NULL;
        if (SUCCEEDED(ICoreWebView2Settings_QueryInterface(settings, &IID_ICoreWebView2Settings4, (void **)&settings4)) && settings4) {
            ICoreWebView2Settings4_put_IsGeneralAutofillEnabled(settings4, FALSE);
            ICoreWebView2Settings4_Release(settings4);
        }
        ICoreWebView2Settings5 *settings5 = NULL;
        if (SUCCEEDED(ICoreWebView2Settings_QueryInterface(settings, &IID_ICoreWebView2Settings5, (void **)&settings5)) && settings5) {
            ICoreWebView2Settings5_put_IsPinchZoomEnabled(settings5, FALSE);
            ICoreWebView2Settings5_Release(settings5);
        }
        ICoreWebView2Settings6 *settings6 = NULL;
        if (SUCCEEDED(ICoreWebView2Settings_QueryInterface(settings, &IID_ICoreWebView2Settings6, (void **)&settings6)) && settings6) {
            ICoreWebView2Settings6_put_IsSwipeNavigationEnabled(settings6, FALSE);
            ICoreWebView2Settings6_Release(settings6);
        }
        ICoreWebView2Settings_Release(settings);
    }
    EventRegistrationToken token;
    ICoreWebView2_add_WebMessageReceived(g_view, &message_handler, &token);
    ICoreWebView2_add_NavigationStarting(g_view, &navigation_handler, &token);
    ICoreWebView2_add_NewWindowRequested(g_view, &popup_handler, &token);
    ICoreWebView2_AddWebResourceRequestedFilter(g_view, UI_ORIGIN L"*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL);
    ICoreWebView2_add_WebResourceRequested(g_view, &resource_handler, &token);
}

static void give_up(const wchar_t *text) {
    MessageBoxW(g_window, text, L"Delta Share", MB_OK | MB_ICONERROR);
    g_exit_code = 1;
    DestroyWindow(g_window);
}

DEFINE_HANDLER_BASE(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, controller)
static HRESULT STDMETHODCALLTYPE controller_invoke(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *self,
        HRESULT result, ICoreWebView2Controller *created) {
    if (FAILED(result) || !created) {
        give_up(L"The window could not be drawn. Restart Delta Share; if the problem continues, repair the "
                L"Microsoft Edge WebView2 Runtime from Windows Settings > Apps.");
        return S_OK;
    }
    g_controller = created;
    ICoreWebView2Controller_AddRef(g_controller);
    if (FAILED(ICoreWebView2Controller_get_CoreWebView2(g_controller, &g_view)) || !g_view) {
        give_up(L"The window could not be drawn.");
        return S_OK;
    }
    apply_theme();
    configure_view();
    /* The page is unpacked fresh on every launch; never let a cached copy of an older build answer. */
    ICoreWebView2_CallDevToolsProtocolMethod(g_view, L"Network.enable", L"{}", NULL);
    ICoreWebView2_CallDevToolsProtocolMethod(g_view, L"Network.setCacheDisabled", L"{\"cacheDisabled\":true}", NULL);
    resize_view();
    ICoreWebView2Controller_put_IsVisible(g_controller, TRUE);
    wchar_t start[96];
    swprintf(start, 96, UI_ORIGIN L"index.html?theme=%ls", g_theme->wide);   /* no flash of the default theme */
    ICoreWebView2_Navigate(g_view, start);
    return S_OK;
}
static ICoreWebView2CreateCoreWebView2ControllerCompletedHandlerVtbl controller_table = {
    controller_query, controller_add_ref, controller_release, controller_invoke };
static ICoreWebView2CreateCoreWebView2ControllerCompletedHandler controller_handler = { &controller_table };

DEFINE_HANDLER_BASE(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, environment)
static HRESULT STDMETHODCALLTYPE environment_invoke(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *self,
        HRESULT result, ICoreWebView2Environment *created) {
    if (FAILED(result) || !created) {
        give_up(L"Delta Share needs the Microsoft Edge WebView2 Runtime to draw its window.\n\n"
                L"It is part of Windows 11. On Windows 10, install \"WebView2 Runtime\" from Microsoft and start Delta Share again.");
        return S_OK;
    }
    g_environment = created;
    ICoreWebView2Environment_AddRef(g_environment);
    ICoreWebView2Environment_CreateCoreWebView2Controller(g_environment, g_window, &controller_handler);
    return S_OK;
}
static ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandlerVtbl environment_table = {
    environment_query, environment_add_ref, environment_release, environment_invoke };
static ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler environment_handler = { &environment_table };

static int start_webview(void) {
    HMODULE loader = load_webview_loader();
    if (!loader) return 0;
    CreateEnvironmentFunction create = (CreateEnvironmentFunction)(void *)GetProcAddress(loader, "CreateCoreWebView2EnvironmentWithOptions");
    if (!create) return 0;
    wchar_t user_data[DS_PATH];
    join(user_data, g_config->state_dir, L"webview");
    return SUCCEEDED(create(NULL, user_data, NULL, &environment_handler));
}

/* ------------------------------------------------------------ window */

static LRESULT CALLBACK window_procedure(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    switch (message) {
    case WM_SIZE:
        if (g_controller) {
            ICoreWebView2Controller_put_IsVisible(g_controller, wparam != SIZE_MINIMIZED);
            if (wparam != SIZE_MINIMIZED) resize_view();
        }
        return 0;
    case WM_MOVE:
    case WM_MOVING:
        if (g_controller) ICoreWebView2Controller_NotifyParentWindowPositionChanged(g_controller);
        break;
    case WM_SETFOCUS:
        if (g_controller) ICoreWebView2Controller_MoveFocus(g_controller, COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        return 0;
    case WM_GETMINMAXINFO: {
        MINMAXINFO *limits = (MINMAXINFO *)lparam;
        UINT dpi = GetDpiForWindow(window);
        limits->ptMinTrackSize.x = MulDiv(876, (int)dpi, 96);
        limits->ptMinTrackSize.y = MulDiv(600, (int)dpi, 96);
        return 0;
    }
    case WM_DPICHANGED: {
        const RECT *suggested = (const RECT *)lparam;
        SetWindowPos(window, NULL, suggested->left, suggested->top, suggested->right - suggested->left,
            suggested->bottom - suggested->top, SWP_NOZORDER | SWP_NOACTIVATE);
        return 0;
    }
    case WM_DS_COMMAND: {
        Command *command = (Command *)lparam;
        handle_command(window, command);
        free(command->json);
        free(command->paths);
        free(command);
        return 0;
    }
    case WM_DS_EVENT:
        handle_event(window, (const wchar_t *)lparam);
        free((void *)lparam);
        return 0;
    case WM_DESTROY:
        if (g_controller) {
            ICoreWebView2Controller_Close(g_controller);
            if (g_view) { ICoreWebView2_Release(g_view); g_view = NULL; }
            ICoreWebView2Controller_Release(g_controller);
            g_controller = NULL;
        }
        if (g_environment) { ICoreWebView2Environment_Release(g_environment); g_environment = NULL; }
        PostQuitMessage(g_exit_code);
        return 0;
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

int host_run(HINSTANCE instance, int show, const AppConfig *config) {
    g_instance = instance;
    g_config = config;
    if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED))) return 1;
    if (!extract_pages()) {
        MessageBoxW(NULL, L"The page files could not be unpacked.", L"Delta Share", MB_OK | MB_ICONERROR);
        CoUninitialize();
        return 1;
    }
    load_theme();
    g_background = CreateSolidBrush(g_theme->canvas);
    WNDCLASSEXW window_class = { .cbSize = sizeof(window_class), .lpfnWndProc = window_procedure, .hInstance = instance,
        .hIcon = LoadIconW(instance, MAKEINTRESOURCEW(1)), .hIconSm = LoadIconW(instance, MAKEINTRESOURCEW(1)),
        .hCursor = LoadCursorW(NULL, (LPCWSTR)IDC_ARROW), .hbrBackground = g_background, .lpszClassName = DS_WINDOW_CLASS };
    if (!RegisterClassExW(&window_class)) { CoUninitialize(); return 1; }
    g_window = CreateWindowExW(0, DS_WINDOW_CLASS, L"Delta Share", WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
        CW_USEDEFAULT, CW_USEDEFAULT, 1100, 740, NULL, NULL, instance, NULL);
    if (!g_window) { CoUninitialize(); return 1; }
    apply_theme();
    UINT dpi = GetDpiForWindow(g_window);
    MONITORINFO monitor = { .cbSize = sizeof(monitor) };
    GetMonitorInfoW(MonitorFromWindow(g_window, MONITOR_DEFAULTTOPRIMARY), &monitor);
    int width = MulDiv(1100, (int)dpi, 96), height = MulDiv(740, (int)dpi, 96);
    int work_width = monitor.rcWork.right - monitor.rcWork.left, work_height = monitor.rcWork.bottom - monitor.rcWork.top;
    if (width > work_width) width = work_width;
    if (height > work_height) height = work_height;
    SetWindowPos(g_window, NULL, monitor.rcWork.left + (work_width - width) / 2,
        monitor.rcWork.top + (work_height - height) / 2, width, height, SWP_NOZORDER | SWP_NOACTIVATE);
    ShowWindow(g_window, show);
    UpdateWindow(g_window);
    start_sharing();
    if (!start_webview()) give_up(L"Delta Share could not load its window runtime (WebView2Loader.dll).");
    MSG msg = {0};
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    /* The window is gone: stop the server (never from its own callback). Late events fail to post and are freed. */
    share_stop(g_share);
    g_share = NULL;
    if (g_background) DeleteObject(g_background);
    CoUninitialize();
    return (int)msg.wParam;
}
