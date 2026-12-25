package com.inkdesk.writer;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Checks GitHub Releases API for newer InkDesk versions using Android's default network. */
final class Updater {
    private static final String DEFAULT_REPO = "Jius99/InkDesk";
    private static final long TTL_MS = 6L * 60L * 60L * 1000L;
    private static final int MAX_BYTES = 2 * 1024 * 1024;
    private static final Object LOCK = new Object();

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("inkdesk_update", Context.MODE_PRIVATE);
    }

    static String currentVersion(Context c) {
        try {
            PackageInfo info = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            return info.versionName != null ? info.versionName : "1.3.0";
        } catch (Exception e) {
            return "1.3.0";
        }
    }

    private static int[] parseVersion(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.startsWith("v") || s.startsWith("V")) s = s.substring(1);
        String[] parts = s.split("[^0-9]+");
        int[] v = new int[]{0, 0, 0};
        for (int i = 0; i < 3 && i < parts.length; i++) {
            if (!parts[i].isEmpty()) {
                try { v[i] = Integer.parseInt(parts[i]); } catch (NumberFormatException ignored) {}
            }
        }
        return v;
    }

    static int compareVersions(String a, String b) {
        int[] va = parseVersion(a), vb = parseVersion(b);
        for (int i = 0; i < 3; i++) {
            if (va[i] != vb[i]) return va[i] > vb[i] ? 1 : -1;
        }
        return 0;
    }

    private static String safeRepo(String raw) {
        String s = raw == null ? "" : raw.trim();
        return s.matches("[a-zA-Z0-9_.-]{1,100}/[a-zA-Z0-9_.-]{1,100}") ? s : DEFAULT_REPO;
    }

    static JSONObject state(Context c) {
        SharedPreferences p = prefs(c);
        String cur = currentVersion(c);
        String repo = safeRepo(p.getString("repo", DEFAULT_REPO));
        String tagName = p.getString("tagName", "");
        String latest = p.getString("latestVersion", "");
        String ignoredTag = p.getString("ignoredTag", "");
        boolean avail = !latest.isEmpty() && compareVersions(latest, cur) > 0;
        JSONObject out = new JSONObject();
        try {
            out.put("currentVersion", cur)
               .put("repo", repo)
               .put("autoCheck", p.getBoolean("autoCheck", true))
               .put("ignoredTag", ignoredTag)
               .put("checkedAt", p.getLong("checkedAt", 0))
               .put("latestVersion", latest)
               .put("tagName", tagName)
               .put("releaseName", p.getString("releaseName", ""))
               .put("publishedAt", p.getString("publishedAt", ""))
               .put("releaseUrl", p.getString("releaseUrl", "https://github.com/" + repo + "/releases"))
               .put("notes", p.getString("notes", ""))
               .put("apkUrl", p.getString("apkUrl", ""))
               .put("apkName", p.getString("apkName", ""))
               .put("hasUpdate", avail && !tagName.equals(ignoredTag))
               .put("updateAvailable", avail)
               .put("error", p.getString("error", ""));
        } catch (JSONException impossible) { throw new AssertionError(impossible); }
        return out;
    }

    static JSONObject setConfig(Context c, String rawJson) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(c);
            SharedPreferences.Editor ed = p.edit();
            try {
                JSONObject input = new JSONObject(rawJson == null ? "{}" : rawJson);
                if (input.has("autoCheck")) ed.putBoolean("autoCheck", input.optBoolean("autoCheck", true));
                if (input.has("repo")) {
                    String r = safeRepo(input.optString("repo", DEFAULT_REPO));
                    if (!r.equals(p.getString("repo", DEFAULT_REPO))) {
                        ed.putString("repo", r).putLong("checkedAt", 0).putString("latestVersion", "").putString("tagName", "");
                    }
                }
                if (input.has("ignoredTag")) ed.putString("ignoredTag", input.optString("ignoredTag", "").trim());
                ed.commit();
            } catch (Exception ignored) {}
            return state(c);
        }
    }

    static JSONObject check(Context c, boolean force) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(c);
            String repo = safeRepo(p.getString("repo", DEFAULT_REPO));
            long last = p.getLong("checkedAt", 0);
            String prevErr = p.getString("error", "");
            if (!force && prevErr.isEmpty() && last > 0 && System.currentTimeMillis() - last < TTL_MS) {
                return state(c);
            }
            String cur = currentVersion(c);
            HttpURLConnection conn = null;
            try {
                URL url = new URL("https://api.github.com/repos/" + repo + "/releases/latest");
                conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("User-Agent", "InkDesk-Android/" + cur);
                conn.setRequestProperty("Accept", "application/vnd.github+json");
                int code = conn.getResponseCode();
                if (code == 404) throw new Exception("未找到对应仓库或暂无 Release");
                if (code == 403) throw new Exception("GitHub API 访问受限，请稍后重试");
                if (code != 200) throw new Exception("GitHub 返回状态码 " + code);
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                try (InputStream in = conn.getInputStream()) {
                    byte[] b = new byte[8192];
                    int n;
                    while ((n = in.read(b)) != -1) {
                        if (buf.size() + n > MAX_BYTES) throw new Exception("GitHub 响应过大");
                        buf.write(b, 0, n);
                    }
                }
                JSONObject data = new JSONObject(new String(buf.toByteArray(), StandardCharsets.UTF_8));
                String tag = data.optString("tag_name", "").trim();
                if (tag.isEmpty()) throw new Exception("Release 缺少版本号");
                String latest = tag.startsWith("v") || tag.startsWith("V") ? tag.substring(1) : tag;
                String apkUrl = "", apkName = "";
                JSONArray assets = data.optJSONArray("assets");
                if (assets != null) {
                    for (int i = 0; i < assets.length(); i++) {
                        JSONObject a = assets.optJSONObject(i);
                        if (a == null) continue;
                        String n = a.optString("name", "");
                        if (n.toLowerCase().endsWith(".apk")) {
                            apkName = n;
                            apkUrl = a.optString("browser_download_url", "");
                            break;
                        }
                    }
                }
                p.edit()
                    .putLong("checkedAt", System.currentTimeMillis())
                    .putString("tagName", tag)
                    .putString("latestVersion", latest)
                    .putString("releaseName", data.optString("name", tag))
                    .putString("publishedAt", data.optString("published_at", ""))
                    .putString("releaseUrl", data.optString("html_url", "https://github.com/" + repo + "/releases/tag/" + tag))
                    .putString("notes", data.optString("body", ""))
                    .putString("apkUrl", apkUrl)
                    .putString("apkName", apkName)
                    .putString("error", "")
                    .commit();
            } catch (Exception e) {
                String msg = e.getMessage();
                if (msg == null || msg.trim().isEmpty()) msg = e.getClass().getSimpleName();
                p.edit()
                    .putLong("checkedAt", System.currentTimeMillis())
                    .putString("error", "检查更新失败：" + msg)
                    .commit();
            } finally {
                if (conn != null) conn.disconnect();
            }
            return state(c);
        }
    }

    static boolean isSafeReleaseUrl(String url) {
        if (url == null) return false;
        return url.startsWith("https://github.com/") ||
               url.startsWith("https://objects.githubusercontent.com/") ||
               url.startsWith("https://release-assets.githubusercontent.com/");
    }

    private Updater() {}
}
