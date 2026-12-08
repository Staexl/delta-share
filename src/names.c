#include "names.h"
#include <windows.h>
#include <stdlib.h>
#include <wctype.h>

static int unwanted(wchar_t c) {
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return 1;
    /* direction overrides can disguise an extension */
    if (c == 0x200e || c == 0x200f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return 1;
    return wcschr(L"<>:\"/\\|?*", c) != NULL;
}

static int is_high(wchar_t c) { return c >= 0xd800 && c <= 0xdbff; }
static int is_low(wchar_t c) { return c >= 0xdc00 && c <= 0xdfff; }

static size_t trim_end(wchar_t *text, size_t length) {
    while (length && (text[length - 1] == L'.' || text[length - 1] == L' ')) --length;
    text[length] = 0;
    return length;
}

/* Length of the extension including its dot, or 0. A leading dot or a very long tail is not an extension. */
static size_t extension_length(const wchar_t *name) {
    const wchar_t *dot = wcsrchr(name, L'.');
    if (!dot || dot == name) return 0;
    size_t length = wcslen(dot);
    return length <= 32 ? length : 0;
}

/* Builds stem + suffix + extension within NAME_LIMIT characters, shortening the stem. */
static void compose(const wchar_t *name, const wchar_t *suffix, wchar_t out[NAME_LIMIT + 1]) {
    size_t length = wcslen(name), extension = extension_length(name), extra = wcslen(suffix);
    size_t stem = length - extension;
    if (stem + extra + extension > NAME_LIMIT) {
        stem = NAME_LIMIT - extra - extension;
        if (stem && is_high(name[stem - 1])) --stem;     /* do not split a surrogate pair */
    }
    wmemcpy(out, name, stem);
    wmemcpy(out + stem, suffix, extra);
    wmemcpy(out + stem + extra, name + length - extension, extension);
    out[stem + extra + extension] = 0;
}

static int device_name(const wchar_t *name) {
    wchar_t base[8];
    size_t length = wcscspn(name, L".");
    while (length && name[length - 1] == L' ') --length;
    if (length < 3 || length > 7) return 0;
    for (size_t i = 0; i < length; ++i) base[i] = (wchar_t)towupper(name[i]);
    base[length] = 0;
    if (!wcscmp(base, L"CON") || !wcscmp(base, L"PRN") || !wcscmp(base, L"AUX") || !wcscmp(base, L"NUL")) return 1;
    if (!wcscmp(base, L"CONIN$") || !wcscmp(base, L"CONOUT$")) return 1;
    if (length != 4 || (wcsncmp(base, L"COM", 3) && wcsncmp(base, L"LPT", 3))) return 0;
    wchar_t digit = base[3];
    return (digit >= L'0' && digit <= L'9') || digit == 0x00b9 || digit == 0x00b2 || digit == 0x00b3;
}

void name_clean(const wchar_t *raw, wchar_t out[NAME_LIMIT + 1]) {
    const wchar_t *part = raw;
    for (const wchar_t *c = raw; *c; ++c) if (*c == L'/' || *c == L'\\') part = c + 1;
    size_t size = wcslen(part);
    wchar_t *kept = malloc((size + 2) * sizeof(wchar_t));
    if (!kept) { wcscpy(out, L"file"); return; }
    size_t used = 0;
    for (size_t i = 0; i < size; ++i) {
        wchar_t c = part[i];
        if (is_high(c) && is_low(part[i + 1])) { kept[used++] = c; kept[used++] = part[++i]; continue; }
        if (is_high(c) || is_low(c) || unwanted(c)) continue;
        if (!used && c == L' ') continue;
        kept[used++] = c;
    }
    used = trim_end(kept, used);
    if (used) {
        compose(kept, L"", out);
        trim_end(out, wcslen(out));
    } else out[0] = 0;
    free(kept);
    if (!out[0]) wcscpy(out, L"file");
    if (device_name(out)) {
        wchar_t renamed[NAME_LIMIT + 2];
        renamed[0] = L'_';
        wcscpy(renamed + 1, out);
        compose(renamed, L"", out);
        trim_end(out, wcslen(out));
    }
}

int name_place(const wchar_t *source, const wchar_t *folder, const wchar_t *name, wchar_t used[NAME_LIMIT + 1]) {
    size_t size = wcslen(folder) + NAME_LIMIT + 2;
    wchar_t *target = malloc(size * sizeof(wchar_t));
    if (!target) return 0;
    int placed = 0;
    for (int number = 1; number < 10000 && !placed; ++number) {
        wchar_t suffix[16] = L"";
        if (number > 1) swprintf(suffix, 16, L" (%d)", number);
        compose(name, suffix, used);
        swprintf(target, size, L"%ls\\%ls", folder, used);
        /* Looking first is much cheaper than a failed move when many "image.jpg" are already there. It is only a
           shortcut: the move has no replace flag, so it refuses to overwrite whatever appeared in between. */
        if (GetFileAttributesW(target) != INVALID_FILE_ATTRIBUTES) continue;
        if (MoveFileExW(source, target, MOVEFILE_WRITE_THROUGH)) placed = 1;
        else {
            DWORD why = GetLastError();
            if (why != ERROR_ALREADY_EXISTS && why != ERROR_FILE_EXISTS
                && GetFileAttributesW(target) == INVALID_FILE_ATTRIBUTES) break;
        }
    }
    free(target);
    return placed;
}
