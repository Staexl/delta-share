/* Making received file names safe, and moving finished files into place without overwriting. */
#ifndef DELTA_SHARE_NAMES_H
#define DELTA_SHARE_NAMES_H
#include <stddef.h>
#include <wchar.h>

#define NAME_LIMIT 200

/* Always produces a usable single file name of at most NAME_LIMIT characters. */
void name_clean(const wchar_t *raw, wchar_t out[NAME_LIMIT + 1]);

/* Moves `source` to folder\name, or folder\name (2).ext and so on. Writes the name used. Returns 1 on success. */
int name_place(const wchar_t *source, const wchar_t *folder, const wchar_t *name, wchar_t used[NAME_LIMIT + 1]);

#endif
