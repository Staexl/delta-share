/* Console driver for the engine, used by the tests.
   share-cli --dir SAVE --web phone [--port P] [--bind 127.0.0.1] [--auto-allow]
   Commands on stdin (UTF-8): offer <path>, remove <id>, say <text>, allow <device>, deny <device>, disconnect, theme <name>, quit.
   Also `share-cli --lan` prints the address share_lan_address would choose. */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "json.h"
#include "share.h"

static Share *volatile server;
static int auto_allow;

static void on_event(void *context, const char *json) {
    (void)context;
    printf("EVENT %s\n", json);
    fflush(stdout);
    if (!auto_allow || strncmp(json, "{\"event\":\"request\"", 18)) return;
    wchar_t wide[1024];
    if (!MultiByteToWideChar(CP_UTF8, 0, json, -1, wide, 1024)) return;
    JsonValue *root = json_parse(wide);
    char device[33] = "";
    WideCharToMultiByte(CP_UTF8, 0, json_text(root, L"device", L""), -1, device, sizeof(device), NULL, NULL);
    json_free(root);
    if (server) share_allow(server, device, 1);
}

static void command(char *line) {
    char *rest = strchr(line, ' ');
    if (rest) *rest++ = 0;
    else rest = line + strlen(line);
    if (!strcmp(line, "offer")) {
        wchar_t path[2048];
        if (!MultiByteToWideChar(CP_UTF8, 0, rest, -1, path, 2048) || !share_offer_file(server, path))
            fprintf(stderr, "cannot offer that file\n");
    } else if (!strcmp(line, "remove")) share_remove_offer(server, atoi(rest));
    else if (!strcmp(line, "say")) { if (!share_send_text(server, rest)) fprintf(stderr, "cannot send that text\n"); }
    else if (!strcmp(line, "allow")) { if (!share_allow(server, rest, 1)) fprintf(stderr, "unknown device\n"); }
    else if (!strcmp(line, "deny")) { if (!share_allow(server, rest, 0)) fprintf(stderr, "unknown device\n"); }
    else if (!strcmp(line, "disconnect")) share_disconnect(server);
    else if (!strcmp(line, "theme")) { if (!share_set_theme(server, rest)) fprintf(stderr, "unknown theme\n"); }
    else if (!strcmp(line, "snapshot")) {
        char *json = share_snapshot(server);
        printf("SNAPSHOT %s\n", json ? json : "null");
        fflush(stdout);
        free(json);
    } else if (*line) fprintf(stderr, "unknown command\n");
}

int wmain(int argc, wchar_t **argv) {
    ShareConfig config = { 0 };
    char bind_ip[64] = "127.0.0.1";
    config.on_event = on_event;
    for (int i = 1; i < argc; ++i) {
        const wchar_t *name = argv[i], *value = i + 1 < argc ? argv[i + 1] : NULL;
        if (!wcscmp(name, L"--auto-allow")) { auto_allow = 1; continue; }
        if (!wcscmp(name, L"--lan")) {
            char address[64];
            if (!share_lan_address(address, sizeof(address))) return 1;
            puts(address);
            return 0;
        }
        if (!value) { fprintf(stderr, "missing value\n"); return 2; }
        if (!wcscmp(name, L"--dir")) config.save_dir = value;
        else if (!wcscmp(name, L"--web")) config.web_dir = value;
        else if (!wcscmp(name, L"--port")) config.port = (unsigned short)_wtoi(value);
        else if (!wcscmp(name, L"--bind")) WideCharToMultiByte(CP_UTF8, 0, value, -1, bind_ip, sizeof(bind_ip), NULL, NULL);
        else { fprintf(stderr, "unknown option\n"); return 2; }
        ++i;
    }
    if (!config.save_dir || !config.web_dir) {
        fprintf(stderr, "usage: share-cli --dir SAVE --web FOLDER [--port P] [--bind IP] [--auto-allow]\n");
        return 2;
    }
    config.bind_ip = bind_ip;
    wchar_t error[256];
    server = share_start(&config, error, 256);
    if (!server) { fprintf(stderr, "%ls\n", error); return 1; }
    char url[128];
    share_url(server, url, sizeof(url));
    printf("URL %s\n", url);
    fflush(stdout);

    static char line[70000];
    while (fgets(line, sizeof(line), stdin)) {
        line[strcspn(line, "\r\n")] = 0;
        if (!strcmp(line, "quit")) break;
        command(line);
    }
    share_stop(server);
    return 0;
}
