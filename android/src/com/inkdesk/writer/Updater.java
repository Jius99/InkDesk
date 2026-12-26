package com.inkdesk.writer;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Checks GitHub Releases for newer InkDesk versions using Android's default network.
 * Automatically falls back to github.com web/Atom/expanded_assets endpoints when
 * api.github.com hits shared-IP/VPN 403/429 rate limits.
 */
final class Updater {
    private static final String DEFAULT_REPO = "Jius99/InkDesk";
    private static final long TTL_MS = 6L * 60L * 60L * 1000L;
    private static final long DEFAULT_API_COOLDOWN_MS = 30L * 60L * 1000L;
    private static final int MAX_BYTES = 2 * 1024 * 1024;
    private static final Object LOCK = new Object();

    private static final Pattern TAG_PATH_RE = Pattern.compile("/releases/tag/([^/?#]+)");
    private static final Pattern ENTRY_RE = Pattern.compile("<entry\\b[^>]*>([\\s\\S]*?)</entry>", Pattern.CASE_INSENSITIVE);
    private static final Pattern LINK_HREF_RE = Pattern.compile("<link\\b[^>]*href=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern ID_RE = Pattern.compile("<id>([\\s\\S]*?)</id>", Pattern.CASE_INSENSITIVE);
    private static final Pattern TITLE_RE = Pattern.compile("<title[^>]*>([\\s\\S]*?)</title>", Pattern.CASE_INSENSITIVE);
    private static final Pattern UPDATED_RE = Pattern.compile("<updated[^>]*>([\\s\\S]*?)</updated>", Pattern.CASE_INSENSITIVE);
    private static final Pattern CONTENT_RE = Pattern.compile("<content[^>]*>([\\s\\S]*?)</content>", Pattern.CASE_INSENSITIVE);
    private static final Pattern APK_HREF_RE = Pattern.compile("href=\"(/[^\"\\s]+/releases/download/[^\"\\s]+\\.apk)\"", Pattern.CASE_INSENSITIVE);

    private static final class ReleaseData {
        String tagName = "";
        String releaseName = "";
        String publishedAt = "";
        String releaseUrl = "";
        String notes = "";
        String apkUrl = "";
        String apkName = "";
    }

    private static final class ApiError extends Exception {
        final int code;
        final boolean noFallback;
        final boolean rateLimited;
        final long resetAt;

        ApiError(String msg, int code, boolean noFallback, boolean rateLimited, long resetAt) {
            super(msg);
            this.code = code;
            this.noFallback = noFallback;
            this.rateLimited = rateLimited;
            this.resetAt = resetAt;
        }
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("inkdesk_update", Context.MODE_PRIVATE);
    }

    static String currentVersion(Context c) {
        try {
            PackageInfo info = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            return info.versionName != null ? info.versionName : "1.4.0";
        } catch (Exception e) {
            return "1.4.0";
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

    private static String decodeSegment(String s) {
        try { return URLDecoder.decode(s, "UTF-8"); } catch (Exception e) { return s; }
    }

    private static String encodeSegment(String s) {
        try { return URLEncoder.encode(s, "UTF-8").replace("+", "%20"); } catch (Exception e) { return s; }
    }

    private static String decodeEntities(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        return raw
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&#39;", "'")
            .replace("&nbsp;", " ")
            .replace("&amp;", "&");
    }

    private static String htmlToText(String escapedHtml) {
        String html = decodeEntities(escapedHtml);
        String plain = html
            .replaceAll("(?i)<li\\b[^>]*>", "\n- ")
            .replaceAll("(?i)</(?:p|div|h[1-6]|li|pre|ul|ol|blockquote)>", "\n")
            .replaceAll("(?i)<br\\s*/?>", "\n")
            .replaceAll("<[^>]+>", "");
        return decodeEntities(plain)
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .replaceAll("[ \\t]+\\n", "\n")
            .replaceAll("\\n{3,}", "\n\n")
            .trim();
    }

    private static String readBody(HttpURLConnection conn) throws Exception {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        try (InputStream in = conn.getInputStream()) {
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) != -1) {
                if (buf.size() + n > MAX_BYTES) throw new Exception("GitHub 响应过大");
                buf.write(b, 0, n);
            }
        }
        return new String(buf.toByteArray(), StandardCharsets.UTF_8);
    }

    private static ReleaseData fetchViaApi(String repo, String cur) throws Exception {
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
            if (code == 404) throw new ApiError("未找到对应仓库或暂无 Release", code, true, false, 0);
            if (code == 403 || code == 429) {
                long resetAt = 0;
                try {
                    String resetHdr = conn.getHeaderField("X-RateLimit-Reset");
                    if (resetHdr != null && !resetHdr.trim().isEmpty()) {
                        resetAt = Long.parseLong(resetHdr.trim()) * 1000L;
                    }
                } catch (Exception ignored) {}
                throw new ApiError("GitHub API 访问受限，请稍后重试", code, false, true, resetAt);
            }
            if (code != 200) throw new ApiError("GitHub 返回状态码 " + code, code, false, false, 0);

            JSONObject data = new JSONObject(readBody(conn));
            String tag = data.optString("tag_name", "").trim();
            if (tag.isEmpty()) throw new Exception("Release 缺少版本号");
            ReleaseData out = new ReleaseData();
            out.tagName = tag;
            out.releaseName = data.optString("name", tag);
            out.publishedAt = data.optString("published_at", "");
            out.releaseUrl = data.optString("html_url", "https://github.com/" + repo + "/releases/tag/" + encodeSegment(tag));
            out.notes = data.optString("body", "");
            JSONArray assets = data.optJSONArray("assets");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject a = assets.optJSONObject(i);
                    if (a == null) continue;
                    String n = a.optString("name", "");
                    if (n.toLowerCase().endsWith(".apk")) {
                        out.apkName = n;
                        out.apkUrl = a.optString("browser_download_url", "");
                        break;
                    }
                }
            }
            return out;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static ReleaseData fetchViaWeb(String repo, String cur) throws Exception {
        String current = "https://github.com/" + repo + "/releases/latest";
        String tag = "";
        for (int hop = 0; hop < 6; hop++) {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(current);
                conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("User-Agent", "InkDesk-Android/" + cur);
                conn.setRequestProperty("Accept", "application/json");
                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    if (loc == null || loc.isEmpty()) break;
                    URL nextUrl = new URL(url, loc);
                    String nextStr = nextUrl.toString();
                    if (!nextStr.startsWith("https://github.com/")) {
                        throw new Exception("拒绝跳转到非 GitHub 域名");
                    }
                    String path = nextUrl.getPath();
                    Matcher m = TAG_PATH_RE.matcher(path);
                    if (m.find()) {
                        tag = decodeSegment(m.group(1)).trim();
                        break;
                    }
                    if (path.endsWith("/releases") || path.endsWith("/releases/")) {
                        throw new Exception("未找到对应仓库或暂无 Release");
                    }
                    current = nextStr;
                    continue;
                }
                if (code == 404) throw new Exception("未找到对应仓库或暂无 Release");
                if (code == 403 || code == 429) throw new Exception("GitHub 访问受限，请稍后重试");
                if (code != 200) throw new Exception("GitHub 返回状态码 " + code);
                String body = readBody(conn);
                try {
                    JSONObject j = new JSONObject(body);
                    tag = j.optString("tag_name", "").trim();
                } catch (Exception ignored) {
                    Matcher m = TAG_PATH_RE.matcher(body);
                    if (m.find()) tag = decodeSegment(m.group(1)).trim();
                }
                break;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        if (tag.isEmpty()) throw new Exception("未能获取最新 Release 版本号");

        ReleaseData out = new ReleaseData();
        out.tagName = tag;
        out.releaseName = tag;
        out.releaseUrl = "https://github.com/" + repo + "/releases/tag/" + encodeSegment(tag);

        // Best-effort Atom feed for release title, timestamp and notes
        HttpURLConnection atomConn = null;
        try {
            atomConn = (HttpURLConnection) new URL("https://github.com/" + repo + "/releases.atom").openConnection();
            atomConn.setInstanceFollowRedirects(true);
            atomConn.setConnectTimeout(6000);
            atomConn.setReadTimeout(7000);
            atomConn.setRequestProperty("User-Agent", "InkDesk-Android/" + cur);
            if (atomConn.getResponseCode() == 200) {
                String xml = readBody(atomConn);
                String encTag = encodeSegment(tag);
                Matcher em = ENTRY_RE.matcher(xml);
                while (em.find()) {
                    String entry = em.group(1);
                    Matcher lm = LINK_HREF_RE.matcher(entry);
                    String href = lm.find() ? decodeEntities(lm.group(1)) : "";
                    Matcher im = ID_RE.matcher(entry);
                    String idStr = im.find() ? decodeEntities(im.group(1)).trim() : "";
                    if (href.endsWith("/releases/tag/" + tag) ||
                        href.endsWith("/releases/tag/" + encTag) ||
                        idStr.endsWith("/" + tag)) {
                        Matcher tm = TITLE_RE.matcher(entry);
                        if (tm.find()) out.releaseName = decodeEntities(tm.group(1)).trim();
                        Matcher um = UPDATED_RE.matcher(entry);
                        if (um.find()) out.publishedAt = decodeEntities(um.group(1)).trim();
                        Matcher cm = CONTENT_RE.matcher(entry);
                        if (cm.find()) out.notes = htmlToText(cm.group(1));
                        break;
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (atomConn != null) atomConn.disconnect();
        }

        // Best-effort expanded_assets fragment for direct APK download link
        HttpURLConnection expConn = null;
        try {
            expConn = (HttpURLConnection) new URL("https://github.com/" + repo + "/releases/expanded_assets/" + encodeSegment(tag)).openConnection();
            expConn.setInstanceFollowRedirects(true);
            expConn.setConnectTimeout(6000);
            expConn.setReadTimeout(7000);
            expConn.setRequestProperty("User-Agent", "InkDesk-Android/" + cur);
            if (expConn.getResponseCode() == 200) {
                String html = readBody(expConn);
                Matcher am = APK_HREF_RE.matcher(html);
                if (am.find()) {
                    String relHref = decodeEntities(am.group(1));
                    out.apkUrl = "https://github.com" + relHref;
                    int slash = relHref.lastIndexOf('/');
                    out.apkName = slash >= 0 ? decodeSegment(relHref.substring(slash + 1)) : "InkDesk.apk";
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (expConn != null) expConn.disconnect();
        }

        return out;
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
            long now = System.currentTimeMillis();
            long last = p.getLong("checkedAt", 0);
            String prevErr = p.getString("error", "");
            if (!force && prevErr.isEmpty() && last > 0 && now - last < TTL_MS) {
                return state(c);
            }
            String cur = currentVersion(c);
            long apiBlockedUntil = p.getLong("apiBlockedUntil", 0);
            try {
                ReleaseData data;
                if (now < apiBlockedUntil) {
                    data = fetchViaWeb(repo, cur);
                } else {
                    try {
                        data = fetchViaApi(repo, cur);
                    } catch (ApiError apiErr) {
                        if (apiErr.rateLimited) {
                            long resetAt = apiErr.resetAt > now
                                ? Math.min(apiErr.resetAt, now + 65L * 60L * 1000L)
                                : (now + DEFAULT_API_COOLDOWN_MS);
                            p.edit().putLong("apiBlockedUntil", Math.max(now + 10L * 60L * 1000L, resetAt)).commit();
                        }
                        if (apiErr.noFallback) throw apiErr;
                        try {
                            data = fetchViaWeb(repo, cur);
                        } catch (Exception webErr) {
                            throw apiErr.rateLimited ? webErr : apiErr;
                        }
                    } catch (Exception apiNetErr) {
                        try {
                            data = fetchViaWeb(repo, cur);
                        } catch (Exception ignored) {
                            throw apiNetErr;
                        }
                    }
                }
                String tag = data.tagName.trim();
                String latest = tag.startsWith("v") || tag.startsWith("V") ? tag.substring(1) : tag;
                p.edit()
                    .putLong("checkedAt", System.currentTimeMillis())
                    .putString("tagName", tag)
                    .putString("latestVersion", latest)
                    .putString("releaseName", data.releaseName != null && !data.releaseName.isEmpty() ? data.releaseName : tag)
                    .putString("publishedAt", data.publishedAt != null ? data.publishedAt : "")
                    .putString("releaseUrl", data.releaseUrl != null && !data.releaseUrl.isEmpty() ? data.releaseUrl : "https://github.com/" + repo + "/releases/tag/" + encodeSegment(tag))
                    .putString("notes", data.notes != null ? data.notes : "")
                    .putString("apkUrl", data.apkUrl != null ? data.apkUrl : "")
                    .putString("apkName", data.apkName != null ? data.apkName : "")
                    .putString("error", "")
                    .commit();
            } catch (Exception e) {
                String msg = e.getMessage();
                if (msg == null || msg.trim().isEmpty()) msg = e.getClass().getSimpleName();
                p.edit()
                    .putLong("checkedAt", System.currentTimeMillis())
                    .putString("error", "检查更新失败：" + msg)
                    .commit();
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
