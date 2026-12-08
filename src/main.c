/* Delta Share entry point: arguments, single instance, folders, and the hand-over of links to Delta Downloader.
 *   DeltaShare.exe [--bind IP] [--save DIR] [--webdata DIR] */
#include "wv2.h"
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include <wctype.h>
#include "json.h"

#define HOST_KEY L"Software\\Google\\Chrome\\NativeMessagingHosts\\com.delta.downloader"
#define MANIFEST_LIMIT 65536

/* ------------------------------------------------------------ links */

static int is_scheme(const wchar_t *text) {
    return !_wcsnicmp(text, L"http://", 7) || !_wcsnicmp(text, L"https://", 8);
}

int delta_link_ok(const wchar_t *url) {
    if (!url || !is_scheme(url)) return 0;
    size_t length = wcslen(url), host = !_wcsnicmp(url, L"https://", 8) ? 8 : 7;
    if (length <= host || length >= DS_LINK) return 0;
    for (const wchar_t *c = url; *c; ++c)
        if (*c <= 0x20 || *c == L'"' || (*c >= 0x7f && *c <= 0x9f) || iswspace(*c) || *c == 0x2028 || *c == 0x2029) return 0;
    return 1;
}

static int is_break(wchar_t c) {
    return c == L' ' || (c >= 9 && c <= 13) || c == 0xa0 || c == 0x2028 || c == 0x2029 || c == 0x3000
        || (c >= 0x2000 && c <= 0x200a) || c == 0x1680 || c == 0x202f || c == 0x205f || c == 0xfeff;
}

/* Exactly one whitespace-separated word may begin with http:// or https:// (the page applies the same rule). */
int delta_link_in(const wchar_t *text, wchar_t *url, size_t count) {
    const wchar_t *found = NULL;
    size_t found_length = 0;
    int links = 0;
    while (text && *text) {
        while (*text && is_break(*text)) ++text;
        const wchar_t *start = text;
        while (*text && !is_break(*text)) ++text;
        size_t length = (size_t)(text - start);
        if (length > 7 && is_scheme(start) && !(length == 8 && !_wcsnicmp(start, L"https://", 8))) {
            ++links;
            found = start;
            found_length = length;
        }
    }
    if (links != 1 || found_length >= count) return 0;
    wmemcpy(url, found, found_length);
    url[found_length] = 0;
    return delta_link_ok(url);
}

/* ------------------------------------------------------------ Delta Downloader */

/* The browser extension's native messaging manifest names the program. Everything here only reads. */
static int manifest_program(const wchar_t *manifest, wchar_t *exe, size_t count) {
    HANDLE file = CreateFileW(manifest, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return 0;
    char *bytes = malloc(MANIFEST_LIMIT + 1);
    DWORD got = 0;
    int ok = bytes && ReadFile(file, bytes, MANIFEST_LIMIT, &got, NULL) && got > 0 && got < MANIFEST_LIMIT;
    CloseHandle(file);
    wchar_t *text = NULL;
    if (ok) {
        bytes[got] = 0;
        const char *start = got >= 3 && !memcmp(bytes, "\xef\xbb\xbf", 3) ? bytes + 3 : bytes;
        int length = MultiByteToWideChar(CP_UTF8, 0, start, -1, NULL, 0);
        text = length > 0 ? malloc((size_t)length * sizeof(wchar_t)) : NULL;
        if (text) MultiByteToWideChar(CP_UTF8, 0, start, -1, text, length);
    }
    free(bytes);
    JsonValue *json = text ? json_parse(text) : NULL;
    free(text);
    const wchar_t *path = json && json->type == JSON_OBJECT ? json_text(json, L"path", L"") : L"";
    wchar_t full[DS_PATH] = L"";
    if (*path && wcslen(path) < DS_PATH) {
        if ((path[0] && path[1] == L':') || (path[0] == L'\\' && path[1] == L'\\')) wcscpy(full, path);
        else {   /* relative to the manifest */
            const wchar_t *slash = wcsrchr(manifest, L'\\');
            if (slash && (size_t)(slash - manifest) + wcslen(path) + 2 < DS_PATH)
                swprintf(full, DS_PATH, L"%.*ls\\%ls", (int)(slash - manifest), manifest, path);
        }
    }
    json_free(json);
    size_t length = wcslen(full);
    if (length < 5 || length >= count || _wcsicmp(full + length - 4, L".exe") || wcschr(full, L'"')) return 0;
    DWORD attributes = GetFileAttributesW(full);
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DIRECTORY)) return 0;
    wcscpy(exe, full);
    return 1;
}

int delta_find(wchar_t *exe, size_t count) {
    static const struct { HKEY root; DWORD view; } places[] = {
        { HKEY_CURRENT_USER, 0 }, { HKEY_LOCAL_MACHINE, RRF_SUBKEY_WOW6464KEY }, { HKEY_LOCAL_MACHINE, RRF_SUBKEY_WOW6432KEY } };
    for (size_t i = 0; i < sizeof(places) / sizeof(*places); ++i) {
        wchar_t manifest[DS_PATH];
        DWORD size = sizeof(manifest);
        if (RegGetValueW(places[i].root, HOST_KEY, NULL, RRF_RT_REG_SZ | places[i].view, NULL, manifest, &size) == ERROR_SUCCESS
            && manifest_program(manifest, exe, count)) return 1;
    }
    return 0;
}

/* "exe" --add "url". The url has no quotes, so only backslashes before the closing quote need doubling. */
int delta_command(wchar_t *out, size_t count, const wchar_t *exe, const wchar_t *url) {
    if (!delta_link_ok(url) || wcschr(exe, L'"')) return 0;
    size_t slashes = 0, length = wcslen(url);
    while (slashes < length && url[length - 1 - slashes] == L'\\') ++slashes;
    if (wcslen(exe) + length + slashes + 16 >= count) return 0;
    int used = swprintf(out, count, L"\"%ls\" --add \"%ls", exe, url);
    if (used < 0) return 0;
    while (slashes--) out[used++] = L'\\';
    out[used++] = L'"';
    out[used] = 0;
    return 1;
}

int delta_add(const wchar_t *url) {
    wchar_t exe[DS_PATH];
    static wchar_t command[DS_PATH + DS_LINK * 2 + 32];
    if (!delta_find(exe, DS_PATH) || !delta_command(command, sizeof(command) / sizeof(*command), exe, url)) return 0;
    STARTUPINFOW startup = { .cb = sizeof(startup) };
    PROCESS_INFORMATION process;
    if (!CreateProcessW(exe, command, NULL, NULL, FALSE, 0, NULL, NULL, &startup, &process)) return 0;
    AllowSetForegroundWindow(process.dwProcessId);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return 1;
}

/* ------------------------------------------------------------ start */

static int full_path(const wchar_t *path, wchar_t *out) {
    DWORD length = GetFullPathNameW(path, DS_PATH, out, NULL);
    return length && length < DS_PATH - 80;   /* room for the files made inside */
}

int wmain(int argc, wchar_t **argv) {
    static AppConfig config;
    int own_data = 0;
    for (int i = 1; i + 1 < argc; ++i) {
        if (!wcscmp(argv[i], L"--bind")) {
            if (!WideCharToMultiByte(CP_UTF8, 0, argv[++i], -1, config.bind_ip, sizeof(config.bind_ip), NULL, NULL))
                config.bind_ip[0] = 0;
        } else if (!wcscmp(argv[i], L"--save")) {
            if (!full_path(argv[++i], config.save_dir)) return 1;
        } else if (!wcscmp(argv[i], L"--webdata")) {
            if (!full_path(argv[++i], config.state_dir)) return 1;
            own_data = 1;
        }
    }

    /* One window per user. A test with its own data folder may run beside it. */
    HANDLE mutex = own_data ? NULL : CreateMutexW(NULL, FALSE, DS_MUTEX_NAME);
    if (mutex && GetLastError() == ERROR_ALREADY_EXISTS) {
        HWND window = NULL;
        for (int i = 0; i < 30 && !(window = FindWindowW(DS_WINDOW_CLASS, NULL)); ++i) Sleep(100);
        if (window) {
            if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
            SetForegroundWindow(window);
        }
        CloseHandle(mutex);
        return 0;
    }

    wchar_t base[DS_PATH];
    if (!config.state_dir[0]) {
        DWORD length = GetEnvironmentVariableW(L"LOCALAPPDATA", base, DS_PATH);
        if (!length || length + 80 >= DS_PATH) return 1;
        swprintf(config.state_dir, DS_PATH, L"%ls\\DeltaShare", base);
    }
    if (!config.save_dir[0]) {
        DWORD length = GetEnvironmentVariableW(L"USERPROFILE", base, DS_PATH);
        if (!length || length + 80 >= DS_PATH) return 1;
        swprintf(config.save_dir, DS_PATH, L"%ls\\Downloads\\Delta Share", base);
    }
    host_make_directories(config.state_dir);
    int result = host_run(GetModuleHandleW(NULL), SW_SHOWDEFAULT, &config);
    if (mutex) CloseHandle(mutex);
    return result;
}
